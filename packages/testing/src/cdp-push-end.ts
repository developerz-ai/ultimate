// Single responsibility: when a push handed to a service worker has ENDED, and how — read from what
// Chrome reports on the tab's session. `ServiceWorker.deliverPushMessage` answers once the browser
// has the message, long before the worker's listener is done with it.
//
// Why the end matters: `registration.getNotifications()` deletes. Chrome drops every stored
// notification its display list does not hold, so a read that lands while `showNotification` is
// still putting one up removes it, and no later read ever answers it (#1884). A test may read only
// once the event is over.

import type { CdpConnection } from '@ultimat3/scraping/cdp';

/** How a push ended when it did not end well. */
export type PushFailure =
  /** Chrome ended the event with a status other than success. */
  | { readonly reason: 'status'; readonly status: string; readonly errors: readonly string[] }
  /** The listener threw. Chrome still calls that event a success. */
  | { readonly reason: 'threw'; readonly errors: readonly string[] }
  /** The worker was stopped, or crashed, with the event running: Chrome reports no end for it. */
  | { readonly reason: 'stopped'; readonly errors: readonly string[] };

/** One push followed from before it is sent. */
export interface FollowedPush {
  /** Settles when the push's event is over: `undefined` for a good end. */
  readonly over: Promise<PushFailure | undefined>;
  /** Whether Chrome reported the event as handed to the worker. */
  dispatched(): boolean;
  /** The worker's uncaught errors since the push was handed over. */
  errors(): readonly string[];
  stop(): void;
}

export interface PushEnds {
  /** Turn on Chrome's record of push events for `session`'s profile. */
  observe(session: string): Promise<unknown>;
  /** Follow the next push of `data` to `registrationId`. Called BEFORE it is sent. */
  follow(session: string, registrationId: string, data: string): FollowedPush;
}

/**
 * How long a rejected event waits for the worker's own words. Chrome reports the error under a
 * millisecond AFTER the end (measured, Chrome 159), and never for a rejection the worker also
 * handled, so the wait has to be short.
 */
export const ERROR_GRACE_MS = 250;

const SERVICE = 'pushMessaging';
const DISPATCHED = 'Push event dispatched';
const COMPLETED = 'Push event completed';
const SUCCESS = 'Success';
/** Chrome's prefix for an unhandled rejection: it may be any promise of the worker's. */
const IN_PROMISE = 'Uncaught (in promise)';

/** One push on its way. */
interface Follower {
  readonly data: string;
  /** `ended`: its event is over, and at most the worker's own words are still to come. */
  phase: 'sent' | 'running' | 'ended';
  readonly statuses: string[];
  readonly errors: Set<string>;
  /** Set while a rejected event waits for its error: ends that wait. */
  heard: (() => void) | undefined;
  readonly finish: (failure: PushFailure | undefined) => void;
}

/** One registration, as one session hears of it. */
interface Lane {
  /** Events handed to the worker and not reported as ended. */
  running: number;
  readonly followers: Set<Follower>;
}

const record = (from: unknown): Record<string, unknown> =>
  typeof from === 'object' && from !== null ? (from as Record<string, unknown>) : {};

const text = (from: unknown): string => (typeof from === 'string' ? from : '');

const metadata = (event: Record<string, unknown>, key: string): string => {
  const pairs = Array.isArray(event['eventMetadata']) ? event['eventMetadata'].map(record) : [];
  return text(pairs.find((pair) => pair['key'] === key)?.['value']);
};

/**
 * The pushes running on every session observed. Chrome gives a test's push no id, so an end cannot
 * be told from another one's on the same registration: pushes that overlap there end TOGETHER, when
 * none is left running, and a failure among them is each one's.
 */
export function pushEnds(connection: CdpConnection): PushEnds {
  const sessions = new Map<string, Map<string, Lane>>();

  const laneOf = (session: string, registrationId: string): Lane => {
    const lanes = sessions.get(session) ?? new Map<string, Lane>();
    sessions.set(session, lanes);
    const lane = lanes.get(registrationId) ?? { running: 0, followers: new Set<Follower>() };
    lanes.set(registrationId, lane);
    return lane;
  };
  const runningOn = (lane: Lane): Follower[] =>
    [...lane.followers].filter((one) => one.phase === 'running');

  /** No event is left running on the lane: each push it held is over, and says how it ended. */
  const settle = (lane: Lane): void => {
    for (const one of runningOn(lane)) {
      one.phase = 'ended';
      const [status] = one.statuses;
      if (status === undefined) {
        const thrown = [...one.errors].filter((error) => !error.startsWith(IN_PROMISE));
        one.finish(thrown.length === 0 ? undefined : { reason: 'threw', errors: thrown });
        continue;
      }
      const refuse = (): void => one.finish({ reason: 'status', status, errors: [...one.errors] });
      if (one.errors.size > 0) {
        refuse();
        continue;
      }
      const timer = setTimeout(refuse, ERROR_GRACE_MS);
      one.heard = () => {
        clearTimeout(timer);
        refuse();
      };
    }
  };

  connection.on('Target.detachedFromTarget', (params) => {
    sessions.delete(text(params['sessionId']));
  });

  connection.on('BackgroundService.backgroundServiceEventReceived', (params, session) => {
    const event = record(params['backgroundServiceEvent']);
    if (session === undefined || event['service'] !== SERVICE) return;
    const lane = laneOf(session, text(event['serviceWorkerRegistrationId']));
    if (event['eventName'] === DISPATCHED) {
      lane.running += 1;
      // An empty message has no payload to report. Two alike are claimed in the order sent.
      const data = metadata(event, 'Payload');
      const own = [...lane.followers].find((one) => one.phase === 'sent' && one.data === data);
      if (own !== undefined) own.phase = 'running';
      return;
    }
    if (event['eventName'] !== COMPLETED) return;
    lane.running = Math.max(0, lane.running - 1);
    const status = metadata(event, 'Status');
    if (status !== SUCCESS) for (const one of runningOn(lane)) one.statuses.push(status);
    if (lane.running === 0) settle(lane);
  });

  connection.on('ServiceWorker.workerErrorReported', (params, session) => {
    const error = record(params['errorMessage']);
    if (session === undefined) return;
    const lane = laneOf(session, text(error['registrationId']));
    for (const one of lane.followers) {
      if (one.phase === 'sent') continue;
      one.errors.add(text(error['errorMessage']));
      one.heard?.();
    }
  });

  connection.on('ServiceWorker.workerVersionUpdated', (params, session) => {
    if (session === undefined) return;
    const versions = Array.isArray(params['versions']) ? params['versions'].map(record) : [];
    for (const version of versions) {
      // The active version's stop only: one it replaced stops with no push of this one's in it.
      if (version['status'] !== 'activated' || version['runningStatus'] !== 'stopped') continue;
      const lane = laneOf(session, text(version['registrationId']));
      lane.running = 0;
      for (const one of runningOn(lane)) {
        one.phase = 'ended';
        one.finish({ reason: 'stopped', errors: [...one.errors] });
      }
    }
  });

  return {
    observe: (session) =>
      Promise.all([
        connection.send('BackgroundService.startObserving', { service: SERVICE }, session),
        connection.send(
          'BackgroundService.setRecording',
          { service: SERVICE, shouldRecord: true },
          session,
        ),
      ]),
    follow(session, registrationId, data) {
      const lane = laneOf(session, registrationId);
      const { promise, resolve } = Promise.withResolvers<PushFailure | undefined>();
      const own: Follower = {
        data,
        phase: 'sent',
        statuses: [],
        errors: new Set(),
        heard: undefined,
        finish: resolve,
      };
      lane.followers.add(own);
      return {
        over: promise,
        dispatched: () => own.phase !== 'sent',
        errors: () => [...own.errors],
        stop: () => void lane.followers.delete(own),
      };
    },
  };
}
