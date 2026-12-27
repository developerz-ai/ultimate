// `loadForReal`: which entry a page left for a document load keeps. What a browser makes of these
// calls is `packages/cli/e2e/client-navigation-history.e2e.test.ts`.
import { describe, expect, test } from 'bun:test';
import { entryOf, loadForReal } from './navigation-history';

const HERE = 'https://app.test/runs';

/** A window on `HERE` that records what is done to its history and its location, in order. */
function leaving(readyState: DocumentReadyState, hasBeenActive: boolean | undefined) {
  const calls: string[] = [];
  let state: unknown = null;
  const win = {
    scrollX: 0,
    scrollY: 640,
    navigator: hasBeenActive === undefined ? {} : { userActivation: { hasBeenActive } },
    document: { readyState },
    location: {
      href: HERE,
      assign: (url: string) => calls.push(`assign ${url}`),
      replace: (url: string) => calls.push(`replace ${url}`),
      reload: () => calls.push('reload'),
    },
    history: {
      get state() {
        return state;
      },
      replaceState: (next: unknown) => {
        state = next;
        calls.push(`save ${String(entryOf(next)?.scroll[1])}`);
      },
      pushState: (_next: unknown, _title: string, url: string) => calls.push(`push ${url}`),
    },
  } as unknown as Window;
  return { win, calls };
}

describe('a page left for a document load', () => {
  test('pressed on while it loads, it keeps its entry: the load takes one of its own', () => {
    const { win, calls } = leaving('interactive', true);
    loadForReal(win, 'https://app.test/pay');
    // Pushed at the page's OWN address: an entry already at the target would be a reload.
    expect(calls).toEqual(['save 640', `push ${HERE}`, 'replace https://app.test/pay']);
  });

  test('loaded, or never pressed on, or in a browser that does not say: the browser decides', () => {
    for (const [readyState, pressed] of [
      ['complete', true],
      ['interactive', false],
      ['interactive', undefined],
    ] as const) {
      const { win, calls } = leaving(readyState, pressed);
      loadForReal(win, 'https://app.test/pay');
      expect(calls).toEqual(['assign https://app.test/pay']);
    }
  });

  test('to its own address, no entry is added', () => {
    const { win, calls } = leaving('interactive', true);
    loadForReal(win, HERE);
    expect(calls).toEqual([`assign ${HERE}`]);
  });

  test('to a fragment of its own, it is reloaded there as before', () => {
    const { win, calls } = leaving('interactive', true);
    loadForReal(win, `${HERE}#top`);
    expect(calls).toEqual([`push ${HERE}#top`, 'reload']);
  });
});
