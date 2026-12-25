// One queued write on the wire: the POST a replay makes, how long a pass waits for its answer, and
// whether a 2xx is the app's at all. A proxy's yes read as the app's drops a write nobody saved.

import {
  BUILD_ID_HEADER,
  CLIENT_REPLAY_SCOPE_HEADER,
  classifyThrown,
  clientTransport,
  isUltimateError,
} from '@ultimat3/core/page';
import type { OutboxEntry } from './outbox-slot';
import { isStrangersNo, markSettled, REPLAYED, unanswered } from './outbox-verdict';
import { type MutationWire, mutationWire } from './pinned-wire';
import { carriedBy } from './record-store';
import type { Scheduler } from './thundering-herd';

/**
 * How long a pass waits for one answer. A browser puts no end to a `fetch`: on a connection a sleep or
 * a network change left dead, it can hang for many minutes, and the pass holds the lock every tab of
 * this user drains under. Longer than a server spends on a keyed write (30 s for a request, 60 s for
 * its run), so an answer that is coming has come.
 */
export const ANSWER_WAIT_MS = 60_000;

/**
 * What `send` answers, or once `ANSWER_WAIT_MS` has passed the refusal of a network that said nothing.
 * The POST is aborted then: over HTTP/1.1 a browser has six connections for the whole site, and six
 * left open are a site that loads nothing more. That takes nothing back: a keyed write runs to its end
 * on the server whoever hangs up, and asking again under its key says what became of it.
 */
export function withinWait<T>(
  send: (signal: AbortSignal) => Promise<T>,
  schedule: Scheduler | undefined,
): Promise<T> {
  const wire = new AbortController();
  const answer = send(wire.signal);
  if (schedule === undefined) return answer;
  return new Promise((resolve, reject) => {
    const stop = schedule(() => {
      // Before the abort, whose own rejection says less.
      reject(unanswered('network', `a queued write had no answer in ${ANSWER_WAIT_MS} ms`));
      wire.abort();
    }, ANSWER_WAIT_MS);
    answer.finally(stop).then(resolve, reject);
  });
}

/**
 * The app, where this write went, or `undefined` for somebody else. Asked with a body that is not JSON,
 * which every action refuses by code and runs nothing for. The code is in the BODY, so it arrives where
 * a proxy strips the headers, a cross-origin API does not expose them or a service worker makes the
 * answer anew; and whoever says yes to everything says yes to this. `named`: its headers do arrive.
 * Not `coded`: a firewall that stops such a body answered for whatever is behind it, app or not.
 */
async function askTheApp(
  { method, url }: MutationWire,
  signal: AbortSignal | undefined,
): Promise<{ readonly named: boolean; readonly coded: boolean } | undefined> {
  let named = false;
  try {
    await clientTransport({
      method,
      url,
      rawBody: '{',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      signal,
      onResponse: ({ headers }) => {
        named = headers.has(BUILD_ID_HEADER);
      },
    });
    return undefined;
  } catch (error) {
    if (!isUltimateError(error)) return undefined;
    const coded = error.code !== 'X_CLIENT_TRANSPORT_FAILED';
    // One that says "later", a 429, has not said no.
    const blocked = isStrangersNo(error) && classifyThrown(error) === undefined;
    return coded || blocked ? { named, coded } : undefined;
  }
}

/** Resolves for a write the app has taken, and for no other. */
export async function sendOverHttp(
  entry: OutboxEntry,
  carried: Set<string>,
  scope: string | undefined,
  signal?: AbortSignal,
): Promise<unknown> {
  const wire = mutationWire(entry.name, entry.input, entry.http);
  const heard: { answer?: Response } = {};
  let output: unknown;
  let unread: unknown;
  try {
    output = await clientTransport({
      method: wire.method,
      url: wire.url,
      body: wire.body,
      idempotencyKey: entry.key,
      // The cookie is whoever signed in last, in any tab; this says who the write is for.
      ...(scope === undefined ? {} : { headers: { [CLIENT_REPLAY_SCOPE_HEADER]: scope } }),
      signal,
      onEnvelope: (envelope) => carriedBy(envelope, carried),
      onResponse: (response) => {
        heard.answer = response;
      },
    });
  } catch (error) {
    if (heard.answer?.ok !== true) {
      if (heard.answer?.headers.get(REPLAYED) === '1') markSettled(error);
      throw error;
    }
    unread = error;
  }
  const { answer } = heard;
  // Only the app names the outcome of a key, on a 2xx once the write is done: saved, whatever became
  // of the body. Every server since 25.0.0 does.
  if (answer === undefined || answer.headers.has(REPLAYED)) return output;
  // No address on it, so no network answered: the app's own transport, or a test's, taken at its word.
  if (unread === undefined && answer.url === '') return output;
  // Cut off on the way: the connection's doing, not a stranger's.
  if (isUltimateError(unread) && unread.meta?.['failure'] === 'network') throw unread;
  // An action that takes no key still names its build. Taken before anything else is asked: the server
  // runs such a write again each time it is sent, so a yes must never be sent after. Not the write's own
  // answer when a redirect led to it.
  const named = answer.headers.has(BUILD_ID_HEADER) && !answer.redirected;
  if (unread === undefined && named) return output;
  const app = await askTheApp(wire, signal);
  // Where the app's headers do arrive, an answer without them is not the app's: one node of a deploy may
  // answer for itself.
  if (unread === undefined && app?.coded && !app.named) return output;
  const doubt =
    unread ??
    unanswered(
      'body',
      `HTTP ${answer.status} for ${wire.url} is not the app's answer; the write is still queued`,
    );
  // The app is there and something else answers for this write, which waiting may not change. Behind a
  // firewall nobody can say, so a page (a maintenance one) is waited out, and a readable yes is told.
  if (app?.coded || (app !== undefined && unread === undefined)) markSettled(doubt);
  throw doubt;
}
