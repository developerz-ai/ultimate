// A double click is one post: the copy of a keyed form waits for the post in front of it and lands where
// that one landed. Later the same content is a NEW post, and every doubt runs both: a write that never
// ran is never answered as accepted. Asked BEFORE the input, the policy and the limits, since what the
// first write changed must not refuse its copy. `withIdempotency`'s own store, holding a landing.

import { logger, REPLAYED_HEADER } from '@ultimat3/core';
import { IdempotencyConflictError, IdempotencyReplayedFailureError } from './errors';
import { crowded, runEnded } from './form-wait';
import { getIdempotencyStore, type IdempotencyStore, withIdempotency } from './idempotency';
import type { Landing, NativeOutcome } from './native-answer';

/**
 * How long after it settled an accepted post answers a copy that was not already waiting, by the
 * store's clock. A second click comes within a second; a person who read the page, fixed a card and
 * went Back does not within ten, and what they send then has never run.
 */
export const COPY_MS = 10_000;

/**
 * Records one form's content may leave behind, one per post that ran. Each later post reads past them,
 * and does so before the rate limit: past this many it runs on its own instead, as with no key.
 */
const MAX_TURNS = 3;

/** For the session read after the run. The write is done, and its answer waits for nothing long. */
const ORG_READ_MS = 1_000;

/** Thrown out of the gate to end a run whose answer no record may stand for. Never seen outside. */
const NOT_KEPT: unique symbol = Symbol('ultimate.action.form-not-kept');

/** What the record of an accepted post holds. */
interface Accepted {
  readonly landing: Landing;
  /** The org it was sent in, and the one it left the person in: it may have made it and moved them. */
  readonly orgs: readonly (string | null)[];
}

export interface FormPost {
  /** The record of this content's `turn`-th post, from 0. */
  readonly key: (turn: number) => string;
  /** The request's own: over, a copy stops waiting and does not run. */
  readonly signal: AbortSignal;
  readonly org: string | null;
  /** The org the same credential names once the post has run. */
  readonly orgNow: () => Promise<string | null>;
  readonly run: () => Promise<NativeOutcome>;
  readonly again: (landing: Landing) => Response;
}

/** `run`'s answer, or `again` of where the post this one is a copy of landed. */
export async function acceptOnce(post: FormPost): Promise<Response> {
  const store = getIdempotencyStore();
  const alone = async (): Promise<Response> => (await post.run()).response;
  if (!tellsLost(store)) return alone();
  /** Here while the post in front still ran, and so its copy, however late the answer comes. */
  let waited = false;
  /** A copy somebody else ran for: nobody is owed its run once its own request is over. */
  let copy = false;
  for (let turn = 0; turn < MAX_TURNS; turn += 1, waited = false) {
    const key = post.key(turn);
    for (;;) {
      if (crowded(key)) return alone();
      const mine: { started: boolean; answer?: NativeOutcome } = { started: false };
      const accept = async (): Promise<Accepted> => {
        // Right before the run, whatever was awaited since the wait: the reservation is let go.
        if (copy) post.signal.throwIfAborted();
        mine.started = true;
        mine.answer = await post.run();
        const { landing } = mine.answer;
        if (landing === undefined) throw NOT_KEPT;
        return { landing, orgs: await orgsOf(post) };
      };
      try {
        const { value, replayed } = await withIdempotency(store, key, null, accept, {
          releaseFailure: true,
        });
        if (replayed) {
          const recent = waited || (await settledRecently(store, key));
          if (recent && value.orgs.includes(post.org)) {
            return marked(post.again(value.landing), '1');
          }
          break;
        }
      } catch (error) {
        if (mine.answer !== undefined) {
          // The action ran: a store that then refused its record costs the protection, never the answer.
          if (error !== NOT_KEPT) logger.error('action.form-key.record-refused', { key, error });
        } else if (mine.started) {
          throw error;
        } else if (error instanceof IdempotencyReplayedFailureError) {
          // The only failure kept here is a lost run's, and that was over a minute ago: a new post.
          break;
        } else if (!(error instanceof IdempotencyConflictError)) {
          throw error;
        }
      }
      if (mine.answer !== undefined) return marked(mine.answer.response, '0');
      if (!(await runEnded(store, key, post.signal))) return alone();
      waited = true;
      copy = true;
    }
  }
  return alone();
}

/**
 * The org the post was sent in and, where the session tells in time, the one it left the person in.
 * Without the second a copy from the new org runs: the doubt costs a second write, never an answer.
 */
async function orgsOf({ org, orgNow }: FormPost): Promise<Accepted['orgs']> {
  const late = Promise.withResolvers<null>();
  const timer = setTimeout(late.resolve, ORG_READ_MS, null);
  try {
    const now = await Promise.race([orgNow().then((read) => ({ read })), late.promise]);
    if (now !== null) return [org, now.read];
    logger.warn('action.form-key.org-unread', { afterMs: ORG_READ_MS });
  } catch (error) {
    logger.warn('action.form-key.org-unread', { error });
  } finally {
    clearTimeout(timer);
  }
  return [org];
}

/**
 * Asked of the store, for only its clock dates the record. One that states no date is a new post. A
 * look that fails says nothing of the post, so it is asked again; a store that is down is the answer.
 */
async function settledRecently(store: IdempotencyStore, key: string): Promise<boolean> {
  const record = await store.get(key).catch((error: unknown) => {
    logger.warn('action.form-key.look-failed', { key, error });
    return store.get(key);
  });
  return record?.settledMs !== undefined && record.settledMs <= COPY_MS;
}

const unfit = new WeakSet<IdempotencyStore>();

/**
 * Whether the store can end a run that is lost. One that cannot (an app's own, written before
 * `endLost`) would hold the form of a killed process for a day, so there a key changes nothing.
 */
function tellsLost(store: IdempotencyStore): boolean {
  if (store.endLost !== undefined) return true;
  if (!unfit.has(store)) {
    unfit.add(store);
    logger.warn('action.form-key.store-unfit', {
      fix: 'endLost: (key, failure, id) => inner.endLost(key, failure, id)   # on the store installed as idempotencyStore, and reserve() has to pass its leaseMs on',
    });
  }
  return false;
}

function marked(response: Response, replayed: '0' | '1'): Response {
  response.headers.set(REPLAYED_HEADER, replayed);
  return response;
}
