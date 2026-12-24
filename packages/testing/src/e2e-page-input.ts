// Key presses, the window and the console, for the page an e2e test holds. Free functions over
// `PageLike` rather than members of it, so no implementation of that interface has to grow: each
// reaches the browser port `e2ePage()` was built over, and refuses by name when that port cannot.

import type { E2eConsoleMessage } from './e2e-console';
import { E2eConsoleErrorsError } from './e2e-errors';
import type { E2eBrowserPage, TabViewport } from './e2e-page';
import { FixtureUnavailableError } from './errors';
import type { PageLike } from './test-types';

/** A WeakMap, so a page nobody holds any more is not kept alive by having been bound. */
const bindings = new WeakMap<PageLike, E2eBrowserPage>();

const DRIVER_PAGE = "the page e2eTest or a test's `{ page }` fixture hands you";

/** Called by `e2ePage()`: the page it answers, and the port behind it. */
export function bindPagePort(page: PageLike, port: E2eBrowserPage): void {
  bindings.set(page, port);
}

const portOf = (page: PageLike, call: string, member: string): E2eBrowserPage => {
  const port = bindings.get(page);
  if (port === undefined) throw new FixtureUnavailableError({ name: call, needs: DRIVER_PAGE });
  if (port[member as keyof E2eBrowserPage] === undefined) {
    throw new FixtureUnavailableError({
      name: call,
      needs: `a page whose driver implements ${member}() — cdpE2eTab does; a hand-rolled E2eBrowserPage may not`,
    });
  }
  return port;
};

/**
 * A REAL key press at whatever has focus, so its default action runs (Tab moves focus, Enter
 * submits): a key name (`Tab`, `Enter`, `Escape`, the arrows …), one printable ASCII character
 * (`?` presses Slash with Shift held, as a US keyboard does; `+` is the chord separator, so `Shift+=`), or a chord with modifiers held
 * (`Shift+Tab`, `Control+k`, `Meta+Shift+Enter`).
 */
export async function pressKey(page: PageLike, key: string): Promise<void> {
  const port = portOf(page, 'pressKey', 'press');
  await port.press?.(key);
}

/**
 * The page's window, from the next layout: `{ width, height }` in screen px, and `zoom` as a
 * person's browser zoom — `{ width: 1280, height: 800, zoom: 2 }` is the 200% check, a 640 CSS px
 * layout at twice the pixels. Not a phone: no touch, no mobile viewport.
 */
export async function setViewport(page: PageLike, size: TabViewport): Promise<void> {
  const port = portOf(page, 'setViewport', 'viewport');
  await port.viewport?.(size);
}

/** The pages whose console the running test read for itself: what it holds is that test's to judge. */
const judged = new WeakSet<PageLike>();

/**
 * Starts the running test's console: the e2e driver calls it as each test starts, on `e2eTest` and
 * on the `{ page }` fixture alike. One round trip first, so a line the previous test printed that
 * is still in flight lands before the clear, never in this test.
 */
export async function markConsoleStart(page: PageLike): Promise<void> {
  judged.delete(page);
  const port = bindings.get(page);
  if (port?.clearConsole === undefined) return;
  await port.evaluate('0');
  port.clearConsole();
}

/**
 * The errors nothing on the page caught since the running test began; none once the test has read
 * the console itself, or on a port that keeps none. No round trip: the driver's own audit has just
 * made one, so every line printed before the body ended is in.
 */
export function uncaughtErrors(page: PageLike): readonly string[] {
  const port = bindings.get(page);
  if (judged.has(page) || port?.clearConsole === undefined) return [];
  const messages = port.consoleMessages?.() ?? [];
  return messages.filter((one) => one.source === 'exception').map((one) => one.text);
}

/**
 * Every console line and uncaught exception since the running test began. One round trip to the
 * page first: the browser sends each console event before the reply to a later call, so a line
 * printed just before this call is in the answer.
 */
export async function consoleMessages(page: PageLike): Promise<readonly E2eConsoleMessage[]> {
  const port = portOf(page, 'consoleMessages', 'consoleMessages');
  // Without a reset the log is the whole tab's, and a previous test's error would fail this one.
  portOf(page, 'consoleMessages', 'clearConsole');
  judged.add(page);
  await port.evaluate('0');
  return port.consoleMessages?.() ?? [];
}

/**
 * Refuses with `X_E2E_CONSOLE_ERRORS`, quoting each, when the page printed `console.error` (or a
 * failed `console.assert`) or threw an uncaught exception since the running test began. Warnings
 * and logs pass; filter `consoleMessages(page)` for a stricter or looser rule.
 */
export async function expectNoConsoleErrors(page: PageLike): Promise<void> {
  const errors = (await consoleMessages(page)).filter((message) => message.level === 'error');
  if (errors.length === 0) return;
  throw new E2eConsoleErrorsError({
    errors: errors.map((message) => message.text),
    url: page.url(),
  });
}
