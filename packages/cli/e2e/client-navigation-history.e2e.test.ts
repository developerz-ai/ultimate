// Client navigation in a real Chrome: back and forward — an entry the app pushed shows its own
// page, and the scroll position is where the visitor left it, both ways, and after a reload or a
// Back that is a full document load.
//
//   bun test packages/cli/e2e/client-navigation-history.e2e.test.ts

import { describe, expect, test } from 'bun:test';
import { tabPortOf } from '../../testing/src/cdp-ports';
import {
  click,
  currentTab,
  hold,
  holdRequest,
  noBrowser,
  read,
  recorded,
  sameDocument,
  start,
  TIMEOUT_MS,
  useBrowser,
} from './client-navigation-fixture';

/** A document can leave before Runtime.evaluate returns. Ask the browser, not the document. */
async function documentBack(): Promise<void> {
  const { connection, sessionId } = tabPortOf(currentTab(), 'the back button');
  const { result } = await connection.send('Page.getNavigationHistory', {}, sessionId);
  const { currentIndex, entries } = result as {
    readonly currentIndex: number;
    readonly entries: readonly { readonly id: number }[];
  };
  const before = entries[currentIndex - 1] ?? expect.unreachable('there is no way back');
  await connection.send('Page.navigateToHistoryEntry', { entryId: before.id }, sessionId);
}

describe.skipIf(noBrowser)('client navigation · history and scroll', () => {
  useBrowser();

  test(
    "back to an entry the app pushed shows that entry's page, not the one on screen",
    async () => {
      await start('/a');
      await read(`history.pushState({ app: 1 }, '', '/a?tab=2')`);
      await click('to-b');
      await currentTab().waitFor('document.title === "B"', 'B');
      await read('history.back()');
      await currentTab().waitFor('document.title === "A"', 'A back');
      expect(await read('location.pathname + location.search')).toBe('/a?tab=2');
      expect(await sameDocument()).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    'scroll: top on a new page, back restores it, and so does forward',
    async () => {
      await start('/a');
      // Through the CSSOM on <html>, which every swap keeps: an inline <style> is refused by the CSP.
      await read('document.documentElement.style.minHeight = "6000px"');
      await read('scrollTo(0, 1200)');
      await click('to-b');
      await currentTab().waitFor('document.title === "B"', 'B');
      expect(await read('scrollY')).toBe(0);
      await read('scrollTo(0, 700)');
      // Saved once the scroll rests, into this entry's own slot of `history.state`: awaited there.
      await currentTab().waitFor(
        'history.state?.__x?.scroll?.[1] === 700',
        'the offset saved into the entry',
      );
      await read('history.back()');
      await currentTab().waitFor('document.title === "A" && scrollY === 1200', 'A, where it was');
      await read('history.forward()');
      await currentTab().waitFor('document.title === "B" && scrollY === 700', 'B, where it was');
    },
    TIMEOUT_MS,
  );

  test(
    'a reload, and a Back that is a full document load, land where the visitor left',
    async () => {
      await start('/tall');
      await read('scrollTo(0, 1500)');
      await currentTab().waitFor(
        'history.state?.__x?.scroll?.[1] === 1500',
        'the offset saved into the entry',
      );
      await read('location.reload()');
      await currentTab().waitFor(
        'window.__kept === undefined && window.__xNavigation !== undefined && scrollY === 1500',
        'the reloaded page, where it was',
      );
      // `navigation: 'document'`: the router hands it to the browser, a real load.
      await click('to-doc');
      await currentTab().waitFor('document.title === "Doc"', 'Doc');
      await documentBack();
      await currentTab().waitFor(
        'document.title === "Tall" && window.__xNavigation !== undefined && scrollY === 1500',
        'Tall again, where it was',
      );
    },
    TIMEOUT_MS,
  );

  test(
    'back to a page left with a visit on its way is that page, never the one it was going to',
    async () => {
      await start('/a');
      const answer = hold('GET /slow soft');
      try {
        await read(`(() => {
          const fetch = window.fetch;
          window.fetch = (...args) => (window.__visit = fetch(...args));
        })()`);
        await click('to-slow');
        await recorded('GET /slow soft');
        // The browser's own way out: a link of another site, an address typed over this one.
        await read(`void setTimeout(() => location.assign('/doc'))`);
        await currentTab().waitFor('document.title === "Doc"', 'the page left for');
      } finally {
        answer();
      }
      await documentBack();
      // Out of the back/forward cache as it was left, so what it was waiting for can still arrive.
      await currentTab().waitFor('window.__kept === "same-document"', 'the page kept');
      expect(await read(`window.__visit.then(() => 'answered', (error) => error.name)`)).toBe(
        'AbortError',
      );
      expect(await read('[document.title, location.pathname]')).toEqual(['A', '/a']);
      await click('to-b');
      await currentTab().waitFor('document.title === "B"', 'the next visit');
      expect(await sameDocument()).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    'back to a page left while the next one waits for its stylesheet wears its own styles alone',
    async () => {
      await start('/a');
      const sheet = hold('GET /late.css full');
      const visit = `window.__xNavigation.navigate(new URL('/late-sheet', location.href).href)`;
      const spacing = `getComputedStyle(document.querySelector('h1')).letterSpacing`;
      try {
        await read(`void (window.__visit = ${visit})`);
        await recorded('GET /late.css full');
        await read(`void setTimeout(() => location.assign('/doc'))`);
        await currentTab().waitFor('document.title === "Doc"', 'the page left for');
        await documentBack();
        await currentTab().waitFor('window.__kept === "same-document"', 'the page kept');
      } finally {
        sheet();
      }
      // Over at once: it waited for the sheet, which would have dressed this page as it arrived.
      expect(await read(`window.__visit.then(() => 'over')`)).toBe('over');
      expect(await read(`[document.title, ${spacing}]`)).toEqual(['A', 'normal']);
      // Given up, not forgotten: the next visit asks for the sheet again.
      await read(visit);
      expect(await read(`[document.title, ${spacing}]`)).toEqual(['Late sheet', '7px']);
      expect(await sameDocument()).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    'back from a document page is the page pressed on, one left while it still loads too',
    async () => {
      await start('/a');
      const lastByte = hold('GET /last.png full');
      const answer = holdRequest('GET /doc soft');
      await read(`location.assign('/unfinished')`);
      await currentTab().waitFor(
        'document.title === "Unfinished" && window.__xNavigation !== undefined',
        'the page, its router up',
      );
      await currentTab().pointerClick('#to-doc');
      // The browser counts a press for some seconds only: the answer here comes after them.
      await currentTab().waitFor(
        'navigator.userActivation.hasBeenActive && !navigator.userActivation.isActive',
        'the press, no longer counted',
        20_000,
      );
      expect(await read('document.readyState')).toBe('interactive');
      answer();
      await currentTab().waitFor('document.title === "Doc"', 'Doc');
      lastByte();
      await documentBack();
      await currentTab().waitFor('document.title !== "Doc"', 'the page before');
      expect(await read('location.pathname')).toBe('/unfinished');
    },
    TIMEOUT_MS,
  );
});
