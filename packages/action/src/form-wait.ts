// Waiting for a post in front that still runs. Bounded, because it comes before the rate limit: copies
// of one slow form, a thousand of them, held every request the process may have open. A few wait, more
// than a person's clicks ever are, and share one look at the store; the rest are not told to.

import { logger, runToCompletion } from '@ultimat3/core';
import type { IdempotencyRecord, IdempotencyStore } from './idempotency';

/** Copies of one post that wait in this process. A double click is one; a browser drops the others. */
export const MAX_WAITING = 4;

/** Between two looks at a post still running: a double click is answered in the first few. */
const POLL_FIRST_MS = 20;
export const POLL_MAX_MS = 250;

interface Wait {
  waiting: number;
  readonly ended: Promise<void>;
}

/** By record key: one poll, whoever it is that waits. An entry lives as long as its poll. */
const waits = new Map<string, Wait>();

export const crowded = (key: string): boolean => (waits.get(key)?.waiting ?? 0) >= MAX_WAITING;

/**
 * Waits until the post under `key` no longer runs, or `signal` (this request's own) ends the wait by
 * throwing. `false`, at once: enough wait already, and this one is on its own.
 */
export async function runEnded(
  store: IdempotencyStore,
  key: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (crowded(key)) return false;
  const wait = waits.get(key) ?? watch(store, key);
  wait.waiting += 1;
  const gone = Promise.withResolvers<never>();
  const leave = (): void => gone.reject(signal.reason);
  signal.addEventListener('abort', leave, { once: true });
  try {
    signal.throwIfAborted();
    await Promise.race([wait.ended, gone.promise]);
  } finally {
    signal.removeEventListener('abort', leave);
    wait.waiting -= 1;
  }
  // Both may be true by now, and a copy nobody waits for must not go on to run the action.
  signal.throwIfAborted();
  return true;
}

function watch(store: IdempotencyStore, key: string): Wait {
  // In nobody's request: the first to wait may leave, and the others still need the answer.
  const ended = runToCompletion(() => poll(store, key)).finally(() => waits.delete(key));
  const wait: Wait = { waiting: 0, ended };
  waits.set(key, wait);
  return wait;
}

/**
 * Asked of the STORE: the post in front may be another replica's. A look that fails says nothing about
 * that post, which may well be accepted: look again, for as long as anybody waits (each has a deadline).
 */
async function poll(store: IdempotencyStore, key: string): Promise<void> {
  for (let waitMs = POLL_FIRST_MS; ; waitMs = Math.min(waitMs * 2, POLL_MAX_MS)) {
    await Bun.sleep(waitMs);
    if ((waits.get(key)?.waiting ?? 0) === 0) return;
    let record: IdempotencyRecord | undefined;
    try {
      record = await store.get(key);
    } catch (error) {
      logger.warn('action.form-key.look-failed', { key, error });
      continue;
    }
    if (record?.status !== 'in-flight' || record.lapsed === true) return;
  }
}
