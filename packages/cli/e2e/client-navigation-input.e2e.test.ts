// Client navigation in a real Chrome, driven by REAL input (`pointerClick`: the pointer moved,
// pressed, released, hit-tested by the browser): a click during the view transition that follows a
// swap still navigates, a press during one leaves it running (#621), and a fast click — no resting
// hover first — sends exactly one request. The fast-click case drives mouseMoved, mousePressed and
// mouseReleased as trusted CDP input back-to-back: `pointerClick`'s in-page settling probes can
// otherwise outlast the router's 65 ms hover-intent timer and arm a prefetch before the press.
//
//   bun test packages/cli/e2e/client-navigation-input.e2e.test.ts
import { describe, expect, test } from 'bun:test';
import { NAVIGATION_PREFETCH_DELAY_MS } from '../../render/src/navigation-rules';
import { tabPortOf } from '../../testing/src/cdp-ports';
import {
  currentTab,
  MARK,
  noBrowser,
  read,
  recorded,
  requests,
  sameDocument,
  start,
  TIMEOUT_MS,
  useBrowser,
} from './client-navigation-fixture';

/**
 * A fast, trusted click: one point read, then move/press/release sent in a single turn. `pointerClick`
 * re-probes actionability after the move; under gate load those CDP round trips can take longer
 * than the router's hover-intent delay, so a prefetch leaves first. The press is real browser input,
 * not a synthetic `PointerEvent`, so the router's own `pointerdown` handler still cancels any armed
 * timer normally.
 */
const fastClick = async (selector: string): Promise<void> => {
  const tab = currentTab();
  const at = (await read(
    `(() => {
      const box = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    })()`,
  )) as { readonly x: number; readonly y: number };
  const { connection, sessionId } = tabPortOf(tab, 'fast click');
  // Three trusted events, queued in one turn: awaiting each reply puts a CDP round trip between
  // `pointerover` and `pointerdown`, and under gate load that gap outlasts the router's 65 ms
  // hover-intent timer. The router cancels the armed timer on `pointerdown`; what it cannot undo
  // is a prefetch that already left. Sending all three before awaiting any reply leaves no gap for
  // the timer, while Chrome still hit-tests every event as trusted input.
  const events = [
    ['mouseMoved', 'none', 0],
    ['mousePressed', 'left', 1],
    ['mouseReleased', 'left', 1],
  ] as const;
  const sent = events.map(([type, button, clickCount]) =>
    connection.send(
      'Input.dispatchMouseEvent',
      { type, x: at.x, y: at.y, button, clickCount },
      sessionId,
    ),
  );
  await Promise.all(sent);
};

describe.skipIf(noBrowser)('client navigation · real input', () => {
  useBrowser();

  test.each([50, 150, 250])(
    'a click %d ms after a swap is answered — the transition overlay never swallows it',
    async (delay) => {
      await start('/a');
      await read(
        `document.addEventListener('ultimate:navigated', () => { window.__landed = location.pathname; })`,
      );
      await currentTab().pointerClick('#to-b');
      await currentTab().waitFor('window.__landed === "/b"', 'B swapped in');
      // real-clock: the delay IS the input — a press N ms into Chrome's own view transition
      await Bun.sleep(delay);
      await currentTab().pointerClick('#to-a');
      await currentTab().waitFor(
        'document.title === "A"',
        `the click ${delay} ms after the swap`,
        5_000,
      );
      expect(await sameDocument()).toBe(true);
    },
    TIMEOUT_MS,
  );

  test.each([
    ['a page that did not opt into prefetch', '#to-b', '/b', 'B'],
    ['a page that did', '#to-eager', '/eager', 'Eager'],
  ])(
    'a fast click on %s sends exactly one request',
    async (_name, link, path, title) => {
      await start('/a');
      await read(MARK);
      // Track fetch settlement as well as the timer: a dispatched request is not yet recorded by
      // the server, and CDP round trips alone need not last through the hover-intent deadline.
      await read(`(() => {
        const fetch = window.fetch;
        window.__inputFetches = [];
        window.fetch = (...args) => {
          const pending = fetch(...args);
          window.__inputFetches.push(pending);
          return pending;
        };
      })()`);
      requests.length = 0;
      await fastClick(link);
      await currentTab().waitFor(`document.title === ${JSON.stringify(title)}`, title);
      // The timer is armed after the input, so its deadline follows the 65 ms intent deadline.
      // Await every fetch started by then before inspecting the server's request log.
      await recorded(`GET ${path} soft`);
      await read(
        `new Promise((resolve) => setTimeout(resolve, ${NAVIGATION_PREFETCH_DELAY_MS})).then(() => Promise.all(window.__inputFetches))`,
      );
      expect(requests.filter((line) => line.startsWith(`GET ${path} `))).toEqual([
        `GET ${path} soft`,
      ]);
      expect(await sameDocument()).toBe(true);
    },
    TIMEOUT_MS,
  );

  /**
   * #621: the router skipped any running view transition on every press, so a named element
   * gliding to its place snapped there the moment the visitor touched the page — a touch that
   * scrolls, a long press. Only a click the overlay swallowed may skip it now: Chrome hit-tests
   * every press to `<html>` during a transition whatever `pointer-events` its overlay has, and
   * only a skipped transition hit-tests the page. The transition is slowed to seconds — the
   * default 250 ms is over before a press could prove anything — and watched through its own
   * animation, whose `playState` a skip turns `idle`.
   */
  const slowTransition = async (): Promise<void> => {
    await start('/a');
    await read(`(() => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync('::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation-duration: 6s }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      document.addEventListener('ultimate:navigated', () => { window.__landed = location.pathname; });
    })()`);
    await currentTab().pointerClick('#to-b');
    await currentTab().waitFor('window.__landed === "/b"', 'B swapped in');
    await currentTab().waitFor(
      `(window.__glide = document.getAnimations().find((a) => String(a.effect && a.effect.pseudoElement).startsWith('::view-transition'))) !== undefined`,
      'the view transition to be animating',
    );
  };
  const gliding = (): Promise<unknown> => read('window.__glide.playState === "running"');

  test(
    'a press mid-transition that is no click (a touch that scrolls) keeps the transition running',
    async () => {
      await slowTransition();
      // The port has no press without its release, so the press is dispatched as Chrome would
      // send a touch-scroll's: down on a non-link, then cancelled — no click follows.
      await read(`(() => {
        const at = document.getElementById('below');
        at.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
        at.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerType: 'touch' }));
      })()`);
      // A frame for a skip to land, were one sent.
      await read('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
      expect(await gliding()).toBe(true);
      expect(await read('document.title')).toBe('B');
    },
    TIMEOUT_MS,
  );

  test(
    'a click on a link mid-transition still lands — the overlay never swallows it',
    async () => {
      await slowTransition();
      expect(await gliding()).toBe(true);
      await currentTab().pointerClick('#to-a');
      await currentTab().waitFor('document.title === "A"', 'the click mid-transition', 5_000);
      expect(await sameDocument()).toBe(true);
    },
    TIMEOUT_MS,
  );
});
