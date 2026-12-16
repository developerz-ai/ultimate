// A streamed soft visit when something moves before its holes land, in a real Chrome: the router
// is stopped from a listener, the visitor's fragment is inside a hole, the line dies under the page
// (a GET, a GET whose URL only differs by its fragment, a POST), or it dies while the visitor's next
// page is still on its way. The fixture and the plain fill: `stream-hole.e2e.test.ts`.
//
//   bun test packages/cli/e2e/stream-hole-recovery.e2e.test.ts

import { describe, expect, test } from 'bun:test';
import { tabPortOf } from '../../testing/src/cdp-ports';
import {
  armBreak,
  cancelOf,
  closeHole,
  freshBefore,
  holdHole,
  noBrowser,
  TIMEOUT_MS,
  useStreamHole,
  WAIT_MS,
  wire,
} from './stream-hole-fixture';

describe.skipIf(noBrowser)('stream · a soft visit when the page or the line moves on', () => {
  const run = useStreamHole();

  test(
    'stop() from an ultimate:navigated listener: the stopped router fills nothing',
    async () => {
      const { tab } = run();
      holdHole();
      await freshBefore(run());
      await tab.evaluate(
        "document.addEventListener('ultimate:navigated', () => window.__xNavigation.stop(), { once: true })",
      );
      const cut = cancelOf('/streamed');
      await tab.pointerClick('#go');
      await tab.waitFor('document.getElementById("waiting") !== null', 'the shell', WAIT_MS);
      // The stopped router cancels the answer it was still reading. Never cancelled, this waits
      // out the test's own deadline, which names it. Cancelled, no chunk can arrive after it.
      await cut;
      closeHole();
      expect(await tab.evaluate('document.getElementById("filled") === null')).toBe(true);
      expect(await tab.evaluate('window.__kept')).toBe('same-document');
    },
    TIMEOUT_MS,
  );

  test(
    'a fragment inside a hole is scrolled to when the hole lands',
    async () => {
      const { tab } = run();
      holdHole();
      await freshBefore(run());
      await tab.pointerClick('#go-late');
      await tab.waitFor('document.getElementById("waiting") !== null', 'the shell', WAIT_MS);
      expect(await tab.evaluate('window.scrollY')).toBe(0);
      closeHole();
      await tab.waitFor('document.getElementById("filled") !== null', 'the hole to fill', WAIT_MS);
      await tab.waitFor(
        'window.scrollY > 0 && document.getElementById("filled").getBoundingClientRect().top < innerHeight',
        'the fragment the hole carried to be scrolled to',
        WAIT_MS,
      );
      expect(await tab.evaluate('window.__kept')).toBe('same-document');
    },
    TIMEOUT_MS,
  );

  test(
    'a GET whose body dies after the shell is loaded for real, a fragment URL too',
    async () => {
      const { tab } = run();
      holdHole();
      await freshBefore(run());
      wire.breakNext = true;
      const broken = armBreak();
      await tab.pointerClick('#go-broken');
      await tab.waitFor('document.getElementById("waiting") !== null', 'the shell', WAIT_MS);
      expect(await tab.evaluate('window.__kept')).toBe('same-document');
      // The real load asks for the hole again: it is answered at once.
      wire.gate = Promise.resolve();
      (await broken)();
      await tab.waitFor(
        'window.__kept === undefined && document.getElementById("filled") !== null',
        'a full load of the page, whose URL only differs by its fragment',
        WAIT_MS,
      );
      expect(await tab.evaluate('location.pathname + location.search + location.hash')).toBe(
        '/streamed?break#filled',
      );
    },
    TIMEOUT_MS,
  );

  test(
    'a POST whose body dies after the shell: ultimate:navigation-error, and never sent again',
    async () => {
      const { tab, base } = run();
      holdHole();
      await freshBefore(run());
      wire.posts.length = 0;
      await tab.evaluate(`document.addEventListener('ultimate:navigation-error', (e) => {
        e.preventDefault();
        window.__failed = e.detail;
      }, { once: true })`);
      wire.breakNext = true;
      const broken = armBreak();
      await tab.evaluate(
        `window.__xNavigation.navigate(${JSON.stringify(`${base}/streamed?break`)}, { method: 'POST', body: new FormData() })`,
      );
      await tab.waitFor('document.getElementById("waiting") !== null', 'the shell', WAIT_MS);
      (await broken)();
      await tab.waitFor('window.__failed !== undefined', 'the error event', WAIT_MS);
      expect(await tab.evaluate('window.__failed.method')).toBe('POST');
      expect(await tab.evaluate('window.__kept')).toBe('same-document');
      expect(wire.posts).toEqual(['/streamed']);
      closeHole();
    },
    TIMEOUT_MS,
  );

  test(
    'a body that dies while the next visit is still on its way leaves that visit alone',
    async () => {
      const { tab } = run();
      holdHole();
      await freshBefore(run());
      // Observe the router's own fill rejection handler returning, not merely the failed read.
      // The held request is still pending when that handler chooses whether to defer recovery.
      await tab.evaluate(`(() => {
        const catchPromise = Promise.prototype.catch;
        Promise.prototype.catch = function (handler) {
          if (typeof handler !== 'function' || !handler.toString().includes('the answer could not be shown')) {
            return catchPromise.call(this, handler);
          }
          return catchPromise.call(this, (error) => {
            const result = handler(error);
            window.__streamHandled = true;
            return result;
          });
        };
        const removeAttribute = Element.prototype.removeAttribute;
        Element.prototype.removeAttribute = function (name) {
          const result = removeAttribute.call(this, name);
          if (this === document.documentElement && name === 'data-x-navigating' && document.title === 'before') {
            window.__nextSettled = true;
          }
          return result;
        };
      })()`);
      wire.breakNext = true;
      const broken = armBreak();
      await tab.pointerClick('#go-broken-plain');
      await tab.waitFor('document.getElementById("waiting") !== null', 'the shell', WAIT_MS);
      let release = wire.release;
      const { connection, sessionId } = tabPortOf(tab, 'stream recovery');
      const requested: string[] = [];
      const unlisten = connection.on('Page.frameRequestedNavigation', (event, session) => {
        if (session === sessionId && typeof event['url'] === 'string') requested.push(event['url']);
      });
      let markHeld = (): void => undefined;
      const heldRequested = new Promise<void>((resolve) => {
        markHeld = resolve;
      });
      Object.defineProperty(wire, 'release', {
        configurable: true,
        get: () => release,
        set: (value: () => void) => {
          release = value;
          markHeld();
        },
      });
      try {
        await tab.pointerClick('#held');
        // The server installs this lever only once it has received the held request.
        await heldRequested;
        (await broken)();
        await tab.waitFor(
          'window.__streamHandled === true',
          'the router to handle the broken stream',
          WAIT_MS,
        );
        expect(await tab.evaluate('window.__kept')).toBe('same-document');
      } finally {
        Object.defineProperty(wire, 'release', {
          configurable: true,
          writable: true,
          value: release,
        });
        release();
      }
      // The router removes this attribute immediately before invoking deferred recovery, in the
      // same task. A later evaluation therefore observes the recovery decision, not just the swap.
      await tab.waitFor('window.__nextSettled === true', 'the next visit to settle', WAIT_MS);
      expect(await tab.evaluate('location.pathname')).toBe('/before');
      expect(await tab.evaluate('window.__kept')).toBe('same-document');
      expect(requested).toEqual([]);
      unlisten();
      closeHole();
    },
    TIMEOUT_MS,
  );
});
