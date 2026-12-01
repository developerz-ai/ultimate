// Single responsibility: a push message delivered to a REAL service worker (CDP's `ServiceWorker`
// domain), so a test proves what the worker's `push` listener does — a notification shown, a
// client told — with no push service and no subscription. `deliverPush(session, …)` is this: a free
// function, never a member, because `E2eSession` is a shape an app may implement (`cdp-ports.ts`).
//
// Chrome answers `ServiceWorker.deliverPushMessage` for an origin or a registration id it does not
// know and delivers nothing, so the registration is resolved HERE from what the browser reported,
// and a push with no active worker to land on is refused before anything is sent.

import type { CdpConnection } from '@ultimat3/scraping/cdp';
import type { E2eSession } from './cdp-e2e-session';
import { sessionPortOf } from './cdp-ports';
import { PushNoActiveWorkerError } from './errors';

export interface DeliverPushOptions {
  /** The origin the worker is registered on: `http://localhost:3000`. */
  readonly origin: string;
  /** The message's payload, unchanged: what the worker's `event.data.text()` reads. */
  readonly data: string;
  /**
   * How long a worker still installing or activating may take to be activated, counted from the
   * call. Default: the session's load budget. A refusal is reached only at the end of it.
   */
  readonly timeoutMs?: number | undefined;
}

export interface PushDeliveryOptions {
  readonly connection: CdpConnection;
  /** The open tabs' sessions, first published first: the domain is enabled on the first that takes it. */
  readonly pageSessions: () => readonly string[];
  /** The default `timeoutMs`. */
  readonly timeoutMs: number;
}

interface Registration {
  readonly scopeURL: string;
  readonly deleted: boolean;
}

interface Version {
  readonly registrationId: string;
  readonly status: string;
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

const originOf = (url: string): string | undefined =>
  URL.canParse(url) ? new URL(url).origin : undefined;

/**
 * The browser's service worker registrations, watched from the first call on: `ServiceWorker.enable`
 * on one open tab reports every registration and version of its profile — all origins — and every
 * change after. The report arrives AFTER the enable answers, and a worker `navigator.serviceWorker
 * .ready` resolved for can still be `activating` (both measured), so a push with nothing activated
 * yet waits for the event that activates one, bounded by `timeoutMs`: event-driven, never polled.
 */
export function pushDelivery(
  options: PushDeliveryOptions,
): (push: DeliverPushOptions) => Promise<void> {
  const { connection } = options;
  let watching: string | undefined;
  const registrations = new Map<string, Registration>();
  const versions = new Map<string, Version>();
  const changed = new Set<() => void>();
  const heard = (): void => {
    for (const listener of [...changed]) listener();
  };

  connection.on('ServiceWorker.workerRegistrationUpdated', (params, session) => {
    if (session !== watching) return;
    for (const raw of entries(params, 'registrations')) {
      const id = text(raw, 'registrationId');
      if (id === undefined) continue;
      registrations.set(id, {
        scopeURL: text(raw, 'scopeURL') ?? '',
        deleted: member(raw, 'isDeleted') === true,
      });
    }
    heard();
  });
  connection.on('ServiceWorker.workerVersionUpdated', (params, session) => {
    if (session !== watching) return;
    for (const raw of entries(params, 'versions')) {
      const id = text(raw, 'versionId');
      const registrationId = text(raw, 'registrationId');
      if (id === undefined || registrationId === undefined) continue;
      versions.set(id, { registrationId, status: text(raw, 'status') ?? '' });
    }
    heard();
  });

  /** The session watching, enabled on the first open tab that takes it; undefined with no tab. */
  const watch = async (): Promise<string | undefined> => {
    const open = options.pageSessions();
    if (watching !== undefined && open.includes(watching)) return watching;
    let refused: unknown;
    for (const session of open) {
      // Set BEFORE the enable: the report it triggers is heard only from the session watched.
      watching = session;
      registrations.clear();
      versions.clear();
      try {
        await connection.send('ServiceWorker.enable', {}, session);
        return session;
      } catch (error) {
        // A tab closed since it was published refuses every call: the next one is asked.
        refused = error;
      }
    }
    watching = undefined;
    if (refused !== undefined) throw refused;
    return undefined;
  };

  const statusesOf = (id: string): string[] =>
    [...versions.values()]
      .filter((version) => version.registrationId === id)
      .map((version) => version.status);

  const activeOn = (origin: string): string | undefined => {
    for (const [id, registration] of registrations) {
      if (registration.deleted || originOf(registration.scopeURL) !== origin) continue;
      if (statusesOf(id).includes('activated')) return id;
    }
    return undefined;
  };

  /** What the browser reported, for the refusal: every registration and its versions' states. */
  const seen = () =>
    [...registrations].map(([id, registration]) => {
      const statuses = statusesOf(id);
      const state = registration.deleted
        ? 'deleted'
        : statuses.length === 0
          ? 'no version'
          : statuses.join('/');
      return { scopeURL: registration.scopeURL, state };
    });

  /** The active registration on `origin`, now or on the event that activates one before `budgetMs`. */
  const resolved = (origin: string, budgetMs: number): Promise<string | undefined> => {
    const now = activeOn(origin);
    if (now !== undefined) return Promise.resolve(now);
    return new Promise((resolve) => {
      const settle = (id: string | undefined): void => {
        clearTimeout(timer);
        changed.delete(listener);
        resolve(id);
      };
      const listener = (): void => {
        const id = activeOn(origin);
        if (id !== undefined) settle(id);
      };
      const timer = setTimeout(() => settle(undefined), budgetMs);
      changed.add(listener);
    });
  };

  return async (push) => {
    const budgetMs = push.timeoutMs ?? options.timeoutMs;
    const origin = originOf(push.origin);
    const session = await watch();
    const registrationId =
      origin === undefined || session === undefined ? undefined : await resolved(origin, budgetMs);
    if (session === undefined || origin === undefined || registrationId === undefined) {
      // Not an origin, or no tab to ask: refused at once, nothing was waited for.
      const waited = session === undefined || origin === undefined ? 0 : budgetMs;
      throw new PushNoActiveWorkerError({ origin: push.origin, seen: seen(), budgetMs: waited });
    }
    await connection.send(
      'ServiceWorker.deliverPushMessage',
      { origin, registrationId, data: push.data },
      session,
    );
  };
}

/**
 * Delivers a push message to the active service worker registered on `origin` in the session's
 * browser — its `push` listener runs with `event.data.text() === data` — with no push service or
 * subscription. Waits up to `timeoutMs` for a worker still activating; none by then is
 * `X_TEST_PUSH_NO_ACTIVE_WORKER`, and nothing is sent. A listener that shows a notification also
 * needs the origin's notification permission, which a headless profile never grants by itself.
 */
export function deliverPush(session: E2eSession, options: DeliverPushOptions): Promise<void> {
  return sessionPortOf(session, 'deliverPush').deliverPush(options);
}
