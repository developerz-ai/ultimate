// Single responsibility: the `e2eBrowser().session` an e2e run publishes — ONE object for the whole
// run that forwards to whichever browser is current, and waits for a relaunch in flight. A file's
// `beforeAll` and an app fixture (`browserNetwork(own, e2eBrowser().session)`) capture the session
// once; captured from a browser a deploy then replaced, every call drove a closed connection.

import type { E2eSession } from './cdp-e2e-session';
import type { SessionPort } from './cdp-ports';
import { registerSessionPort, sessionPortOf } from './cdp-ports';

export interface CurrentSession {
  /** The current browser's session, now: for the synchronous reads. */
  now(): E2eSession;
  /** The current browser's session once any relaunch in flight has landed. */
  settled(): Promise<E2eSession>;
}

export function followingSession(current: CurrentSession): E2eSession {
  const port = (session: E2eSession): SessionPort => sessionPortOf(session, 'e2eBrowser().session');
  const session: E2eSession = {
    newTab: async () => (await current.settled()).newTab(),
    addInitScript: async (source) => (await current.settled()).addInitScript(source),
    offline: async (enabled) => (await current.settled()).offline(enabled),
    setCookie: async (url, name, value) => (await current.settled()).setCookie(url, name, value),
    sockets: () => current.now().sockets(),
    requests: () => current.now().requests(),
  };
  // The free functions (`newBrowserContext`, `grantPermissions`, `deliverPush`) reach the current
  // browser's port through this one.
  registerSessionPort(session, {
    get connection() {
      return port(current.now()).connection;
    },
    openTab: async (id) => port(await current.settled()).openTab(id),
    deliverPush: async (push, tab) => port(await current.settled()).deliverPush(push, tab),
    useContext: (context) => port(current.now()).useContext(context),
    context: async () => port(await current.settled()).context(),
    setCookieIn: async (id, url, name, value) =>
      port(await current.settled()).setCookieIn(id, url, name, value),
  });
  return session;
}
