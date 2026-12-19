// Single responsibility: the CDP behind a harness tab or session, for the free functions that drive
// a domain neither port names (`WebAuthn`, `Target.createBrowserContext`, `ServiceWorker`). Kept
// beside the objects, not on them: `E2eTab` and `E2eSession` are shapes an app may implement, and a
// member added to either would be a member every hand-rolled one lacks.

import type { CdpConnection } from '@ultimat3/scraping/cdp';
import type { E2eTab } from './cdp-e2e-page';
import type { PushDelivery } from './cdp-e2e-push';
import type { E2eSession } from './cdp-e2e-session';
import { FixtureUnavailableError } from './errors';

export interface TabPort {
  readonly connection: CdpConnection;
  readonly sessionId: string;
}

export interface SessionPort {
  readonly connection: CdpConnection;
  /** A tab in `browserContextId`'s profile, attached and audited as `newTab()`'s is. */
  openTab(browserContextId: string): Promise<E2eTab>;
  /** `deliverPush(session, options)`: one per session, so the registrations it watched are kept. */
  readonly deliverPush: PushDelivery;
  /**
   * The profile `newTab()`, `setCookie()`, `grantPermissions` and `deliverPush` default to from now
   * on: a context id, `undefined` for the browser's first, or a switch still in flight — which
   * every default waits for, and whose refusal every default answers with (`e2e-file-context.ts`).
   */
  useContext(context: string | undefined | Promise<string | undefined>): void;
  /** The default profile, once a switch in flight has landed. */
  context(): Promise<string | undefined>;
  /** `setCookie` into `browserContextId`, past the wait: what a switch seeds its own context with. */
  setCookieIn(
    browserContextId: string | undefined,
    url: string,
    name: string,
    value: string,
  ): Promise<void>;
}

const tabs = new WeakMap<object, TabPort>();
const sessions = new WeakMap<object, SessionPort>();

export const registerTabPort = (tab: E2eTab, port: TabPort): void => {
  tabs.set(tab, port);
};

export const registerSessionPort = (session: E2eSession, port: SessionPort): void => {
  sessions.set(session, port);
};

/** A tab `cdpE2eTab` built; a hand-rolled one is refused by name, never driven blind. */
export function tabPortOf(tab: E2eTab, what: string): TabPort {
  const port = tabs.get(tab);
  if (port === undefined) {
    throw new FixtureUnavailableError({
      name: what,
      needs: 'a tab cdpE2eTab built — e2eBrowser().page or session.newTab()',
    });
  }
  return port;
}

/** A session `cdpE2eSession` built — `e2eBrowser().session`. */
export function sessionPortOf(session: E2eSession, what: string): SessionPort {
  const port = sessions.get(session);
  if (port === undefined) {
    throw new FixtureUnavailableError({
      name: what,
      needs: 'a session cdpE2eSession built — e2eBrowser().session',
    });
  }
  return port;
}
