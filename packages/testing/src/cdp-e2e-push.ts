// Single responsibility: a push message delivered to a REAL service worker (CDP's `ServiceWorker`
// domain), so a test proves what the worker's `push` listener does — a notification shown, a
// client told — with no push service and no subscription. `deliverPush(session, …)` is this: a free
// function, never a member, because `E2eSession` is a shape an app may implement (`cdp-ports.ts`).
//
// Chrome answers `ServiceWorker.deliverPushMessage` for an origin or a registration id it does not
// know and delivers nothing, so the registration is resolved HERE from what the browser reported,
// and a push with no single active worker to land on is refused before anything is sent. It answers
// that call before the listener is done, so the push's END is followed too (`cdp-push-end.ts`).

import type { CdpConnection } from '@ultimat3/scraping/cdp';
import { CdpTimeoutError } from '@ultimat3/scraping/cdp';
import type { E2eTab } from './cdp-e2e-page';
import type { E2eSession } from './cdp-e2e-session';
import { sessionPortOf, tabPortOf } from './cdp-ports';
import type { PushFailure } from './cdp-push-end';
import { pushEnds } from './cdp-push-end';
import type { ReportedRegistration } from './errors';
import {
  FixtureUnavailableError,
  PushEventFailedError,
  PushNoActiveWorkerError,
  PushWorkerAmbiguousError,
} from './errors';

export interface DeliverPushOptions {
  /** The origin the worker is registered on: `http://localhost:3000`. */
  readonly origin: string;
  /** The message's payload, unchanged: what the worker's `event.data.text()` reads. */
  readonly data: string;
  /**
   * The registration's scope URL (`http://localhost:3000/app/`), required when the origin has more
   * than one active worker: with none given that is `X_TEST_PUSH_WORKER_AMBIGUOUS`.
   */
  readonly scope?: string | undefined;
  /**
   * A tab of the profile the worker is registered in: a tab of `newBrowserContext(session)` reaches
   * that context's workers. A tab of another browser is `X_TEST_FIXTURE_UNAVAILABLE`. Default:
   * the first open tab of the session's default profile — the file's own in an e2e run.
   */
  readonly tab?: E2eTab | undefined;
  /**
   * The whole call's budget, counted from the call: enabling the domains on the tab, waiting for a
   * worker still installing or activating, then for its `push` event to end. Default: the session's
   * load budget.
   */
  readonly timeoutMs?: number | undefined;
}

export interface PushDeliveryOptions {
  readonly connection: CdpConnection;
  /** The open tabs' sessions, first published first: with no `tab`, the first that takes the domain. */
  readonly pageSessions: () => readonly string[];
  /** The default `timeoutMs`. */
  readonly timeoutMs: number;
  /** The clock deadlines are counted on. Default `performance.now`; a test passes its own. */
  readonly now?: (() => number) | undefined;
}

/** What the session's port runs: the options, and the session of `options.tab` when one is given. */
export type PushDelivery = (
  push: DeliverPushOptions,
  tabSession: string | undefined,
) => Promise<void>;

/** Deleted registrations kept for a refusal to name: the newest, never every one ever seen. */
export const RETIRED_KEPT = 8;

/** One profile's registrations, as one tab's `ServiceWorker` domain reports them. */
interface Watcher {
  /** The tab session whose domain reports this profile, and that a push is delivered on. */
  readonly session: string;
  /** The enable, shared by every push that arrives while it is in flight. */
  readonly enabled: Promise<void>;
  /** Live registrations only: id → scope. A deleted one moves to `retired`. */
  readonly scopes: Map<string, string>;
  /** registration id → version id → status. A `redundant` version is dropped. */
  readonly versions: Map<string, Map<string, string>>;
  readonly retired: string[];
  readonly changed: Set<() => void>;
}

const member = (from: unknown, key: string): unknown =>
  typeof from === 'object' && from !== null ? (from as Record<string, unknown>)[key] : undefined;

const text = (from: unknown, key: string): string | undefined => {
  const value = member(from, key);
  return typeof value === 'string' ? value : undefined;
};

const entries = (from: unknown, key: string): readonly unknown[] => {
  const value = member(from, key);
  return Array.isArray(value) ? value : [];
};

const parsed = (url: string): URL | undefined => (URL.canParse(url) ? new URL(url) : undefined);

/** A URL as a refusal may print it: origin and path, never credentials, query or fragment. */
const shown = (url: string): string => {
  const at = parsed(url);
  return at === undefined ? '' : `${at.origin}${at.pathname}`;
};

const onOrigin = (scope: string, origin: string): boolean => parsed(scope)?.origin === origin;

/**
 * The browser's service worker registrations, one watcher per tab asked: `ServiceWorker.enable` on
 * a tab reports every registration and version of ITS profile — all origins — and every change
 * after. The report arrives AFTER the enable answers, and a worker `navigator.serviceWorker.ready`
 * resolved for can still be `activating` (both measured), so a push with nothing activated yet
 * waits for the event that activates one, inside the call's one deadline: event-driven, never
 * polled.
 */
export function pushDelivery(options: PushDeliveryOptions): PushDelivery {
  const { connection } = options;
  const now = options.now ?? (() => performance.now());
  const watchers = new Map<string, Watcher>();
  const ends = pushEnds(connection);

  // A tab gone is its watcher gone, a tab named by `tab` included: the open-tab sweep below reaches
  // only pushes that name none, so a suite naming its tab kept one watcher per disposed tab.
  connection.on('Target.detachedFromTarget', (params) => {
    const session = text(params, 'sessionId');
    if (session !== undefined) watchers.delete(session);
  });

  connection.on('ServiceWorker.workerRegistrationUpdated', (params, session) => {
    const watcher = session === undefined ? undefined : watchers.get(session);
    if (watcher === undefined) return;
    for (const raw of entries(params, 'registrations')) {
      const id = text(raw, 'registrationId');
      if (id === undefined) continue;
      const scope = text(raw, 'scopeURL') ?? '';
      if (member(raw, 'isDeleted') !== true) {
        watcher.scopes.set(id, scope);
        continue;
      }
      watcher.scopes.delete(id);
      watcher.versions.delete(id);
      watcher.retired.push(scope);
      if (watcher.retired.length > RETIRED_KEPT) watcher.retired.shift();
    }
    for (const heard of [...watcher.changed]) heard();
  });
  connection.on('ServiceWorker.workerVersionUpdated', (params, session) => {
    const watcher = session === undefined ? undefined : watchers.get(session);
    if (watcher === undefined) return;
    for (const raw of entries(params, 'versions')) {
      const id = text(raw, 'versionId');
      const registrationId = text(raw, 'registrationId');
      if (id === undefined || registrationId === undefined) continue;
      const status = text(raw, 'status') ?? '';
      const owned = watcher.versions.get(registrationId) ?? new Map<string, string>();
      if (status === 'redundant') owned.delete(id);
      else owned.set(id, status);
      if (owned.size === 0) watcher.versions.delete(registrationId);
      else watcher.versions.set(registrationId, owned);
    }
    for (const heard of [...watcher.changed]) heard();
  });

  /**
   * The watcher on `session`, its enable shared by every push while in flight and dropped if
   * refused. Each caller waits for it only to ITS OWN deadline, whoever started it: a short push is
   * refused at its own time, and a long one is never cut short by a short one's budget.
   */
  const watcherOn = (session: string, deadline: number, budgetMs: number): Promise<Watcher> => {
    let watcher = watchers.get(session);
    if (watcher === undefined) {
      const made: Watcher = {
        session,
        // The connection's own per-call deadline, never the first caller's: a push that joins
        // later may have longer, and each caller is bounded by its own race below.
        enabled: Promise.all([
          connection.send('ServiceWorker.enable', {}, session),
          ends.observe(session),
        ]).then(() => undefined),
        scopes: new Map(),
        versions: new Map(),
        retired: [],
        changed: new Set(),
      };
      watchers.set(session, made);
      made.enabled.catch(() => {
        if (watchers.get(session) === made) watchers.delete(session);
      });
      watcher = made;
    }
    const ready = watcher;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new CdpTimeoutError({
              method: `ServiceWorker.enable on ${session}`,
              timeoutMs: budgetMs,
            }),
          ),
        Math.max(0, deadline - now()),
      );
    });
    return Promise.race([ready.enabled.then(() => ready), late]).finally(() => clearTimeout(timer));
  };

  /** With no `tab`: the first open tab that takes the domain. A tab gone since is passed over. */
  const firstWatcher = async (deadline: number, budgetMs: number): Promise<Watcher | undefined> => {
    const open = options.pageSessions();
    for (const session of [...watchers.keys()]) {
      if (!open.includes(session)) watchers.delete(session);
    }
    let refused: unknown;
    for (const session of open) {
      try {
        return await watcherOn(session, deadline, budgetMs);
      } catch (error) {
        // Out of time is out of time on every tab: the next would be refused the same way.
        if (error instanceof CdpTimeoutError) throw error;
        refused = error;
      }
    }
    if (refused !== undefined) throw refused;
    return undefined;
  };

  const statusesOf = (watcher: Watcher, id: string): string[] => [
    ...(watcher.versions.get(id)?.values() ?? []),
  ];

  const activeOn = (watcher: Watcher, origin: string, scope: string | undefined): string[] =>
    [...watcher.scopes]
      .filter(([id, at]) => {
        if (!onOrigin(at, origin) || (scope !== undefined && at !== scope)) return false;
        return statusesOf(watcher, id).includes('activated');
      })
      .map(([id]) => id);

  /** The requested origin's registrations, live then retired, for the refusal. */
  const seenOn = (watcher: Watcher, origin: string): ReportedRegistration[] => [
    ...[...watcher.scopes]
      .filter(([, at]) => onOrigin(at, origin))
      .map(([id, at]) => {
        const statuses = statusesOf(watcher, id);
        return {
          scope: shown(at),
          state: statuses.length === 0 ? 'no version' : statuses.join('/'),
        };
      }),
    ...watcher.retired
      .filter((at) => onOrigin(at, origin))
      .map((at) => ({ scope: shown(at), state: 'deleted' })),
  ];

  /** The active registrations on `origin`, now or on the first event that activates one by `deadline`. */
  const resolved = (
    watcher: Watcher,
    origin: string,
    scope: string | undefined,
    deadline: number,
  ): Promise<string[]> => {
    const found = activeOn(watcher, origin, scope);
    if (found.length > 0) return Promise.resolve(found);
    return new Promise((resolve) => {
      const settle = (ids: string[]): void => {
        clearTimeout(timer);
        watcher.changed.delete(listener);
        resolve(ids);
      };
      const listener = (): void => {
        const ids = activeOn(watcher, origin, scope);
        if (ids.length > 0) settle(ids);
      };
      const timer = setTimeout(() => settle([]), Math.max(0, deadline - now()));
      watcher.changed.add(listener);
    });
  };

  return async (push, tabSession) => {
    const budgetMs = push.timeoutMs ?? options.timeoutMs;
    const deadline = now() + budgetMs;
    // Validated before any call: a typo is refused at once, never after a tab's refusal.
    const origin = parsed(push.origin)?.origin;
    const scope = push.scope === undefined ? undefined : parsed(push.scope)?.href;
    if (
      origin === undefined ||
      origin === 'null' ||
      (push.scope !== undefined && scope === undefined)
    ) {
      throw new PushNoActiveWorkerError({ reason: 'not-an-origin' });
    }
    const watcher =
      tabSession === undefined
        ? await firstWatcher(deadline, budgetMs)
        : await watcherOn(tabSession, deadline, budgetMs);
    if (watcher === undefined) throw new PushNoActiveWorkerError({ reason: 'no-tab' });
    let ids = await resolved(watcher, origin, scope, deadline);
    // An update can land between the wait settling and this line running — the worker found may be
    // deleted or replaced by then. What is sent is what is current; a match gone is waited for again.
    while (ids.length > 0 && now() <= deadline) {
      const current = activeOn(watcher, origin, scope);
      if (current.length > 0) {
        ids = current;
        break;
      }
      ids = await resolved(watcher, origin, scope, deadline);
    }
    if (ids.length > 1) {
      const scopes = ids.map((id) => shown(watcher.scopes.get(id) ?? ''));
      throw new PushWorkerAmbiguousError({ origin, scopes });
    }
    // A worker found only once this call's deadline had passed is not one it may push to.
    const [registrationId] = now() > deadline ? [] : ids;
    if (registrationId === undefined) {
      throw new PushNoActiveWorkerError({
        reason: 'none-active',
        origin,
        scope: scope === undefined ? undefined : shown(scope),
        seen: seenOn(watcher, origin),
        budgetMs,
      });
    }
    // Followed from before it is sent: an end reported ahead of this call's answer still counts.
    const followed = ends.follow(watcher.session, registrationId, push.data);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failure: PushFailure | 'late' | undefined;
    try {
      await connection.send(
        'ServiceWorker.deliverPushMessage',
        { origin, registrationId, data: push.data },
        watcher.session,
      );
      const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), Math.max(0, deadline - now()));
      });
      failure = await Promise.race([followed.over, late]);
    } finally {
      clearTimeout(timer);
      followed.stop();
    }
    if (failure === undefined) return;
    throw new PushEventFailedError({
      scope: shown(watcher.scopes.get(registrationId) ?? ''),
      failure:
        failure === 'late'
          ? {
              reason: 'late',
              dispatched: followed.dispatched(),
              errors: followed.errors(),
              budgetMs,
            }
          : failure,
    });
  };
}

/**
 * Delivers a push message to the active service worker registered on `origin` in the session's
 * browser — its `push` listener runs with `event.data.text() === data` — with no push service or
 * subscription, and resolves once that event is OVER: what the listener put in `waitUntil` is done,
 * so a notification it shows can be read. Read it only then: `registration.getNotifications()`
 * during the event can delete the notification being shown, for good.
 *
 * Waits, inside `timeoutMs`, for a worker still activating; none by then is
 * `X_TEST_PUSH_NO_ACTIVE_WORKER`, more than one with no `scope` is `X_TEST_PUSH_WORKER_AMBIGUOUS`,
 * and either way nothing is sent. A listener that throws, whose `waitUntil` work is refused, or that
 * has not ended by the deadline is `X_TEST_PUSH_EVENT_FAILED` with the worker's own error. One that
 * shows a notification also needs the origin's notification permission, which a headless profile
 * never grants by itself. Pushes that overlap on one registration resolve together.
 */
export async function deliverPush(session: E2eSession, options: DeliverPushOptions): Promise<void> {
  const port = sessionPortOf(session, 'deliverPush');
  const tab = options.tab === undefined ? undefined : tabPortOf(options.tab, 'deliverPush');
  // A tab of another browser names a session this connection does not have.
  if (tab !== undefined && tab.connection !== port.connection) {
    throw new FixtureUnavailableError({
      name: 'deliverPush',
      needs:
        'a tab of the same browser as the session — session.newTab() or newBrowserContext(session)',
    });
  }
  await port.deliverPush(options, tab?.sessionId);
}
