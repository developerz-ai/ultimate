// Single responsibility: the `e2eBrowser().session` and `.page` an e2e run publishes — ONE object
// each for the whole run, forwarding to whichever browser and file tab are current, after a relaunch
// or file switch in flight.

// A file's `beforeAll` and an app fixture (`browserNetwork(own, e2eBrowser().session)`) capture
// them once: captured from a browser a deploy then replaced, every call drove a closed connection;
// read before the file's switch landed, the last file's tab.

import type { E2eTab } from './cdp-e2e-page';
import type { E2eSession } from './cdp-e2e-session';
import type { SessionPort } from './cdp-ports';
import { registerSessionPort, registerTabPort, sessionPortOf, tabPortOf } from './cdp-ports';

/** What one of the run's objects follows: the current one now, and once nothing is in flight. */
export interface Current<T> {
  /** Now: for the synchronous reads. */
  now(): T;
  /** Once any relaunch or file switch in flight has landed. */
  settled(): Promise<T>;
}

export type CurrentSession = Current<E2eSession>;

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

/**
 * The file's tab, followed: every call waits for a switch or relaunch in flight, then drives the
 * tab current then. `url()`, `targetId` and the console are read now. A free function handed it
 * (`addVirtualAuthenticator`, `deliverPush({ tab })`) reaches the current tab's port.
 */
export function followingTab(current: Current<E2eTab>): E2eTab {
  const later = async (): Promise<E2eTab> => current.settled();
  const tab: E2eTab = {
    get targetId() {
      return current.now().targetId;
    },
    url: () => current.now().url(),
    goto: async (url, options) => (await later()).goto(url, options),
    evaluate: async (expression) => (await later()).evaluate(expression),
    click: async (selector) => (await later()).click(selector),
    offline: async (enabled) => (await later()).offline(enabled),
    scripting: async (enabled) => (await later()).scripting(enabled),
    pointerClick: async (selector) => (await later()).pointerClick(selector),
    touchDrag: async (from, to, steps) => (await later()).touchDrag(from, to, steps),
    press: async (key) => (await later()).press(key),
    accessibilityTree: async (request) => (await later()).accessibilityTree(request),
    viewport: async (size) => (await later()).viewport?.(size),
    consoleMessages: () => current.now().consoleMessages?.() ?? [],
    clearConsole: () => current.now().clearConsole?.(),
    reload: async () => (await later()).reload(),
    waitFor: async (expression, what, timeoutMs) =>
      (await later()).waitFor(expression, what, timeoutMs),
    indexedDbNames: async () => (await later()).indexedDbNames(),
    restoreEmulation: async () => (await later()).restoreEmulation?.(),
    close: async () => (await later()).close(),
  };
  registerTabPort(tab, {
    get connection() {
      return tabPortOf(current.now(), 'e2eBrowser().page').connection;
    },
    get sessionId() {
      return tabPortOf(current.now(), 'e2eBrowser().page').sessionId;
    },
  });
  return tab;
}
