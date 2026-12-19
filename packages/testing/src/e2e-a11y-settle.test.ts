// The in-page half of the a11y audit's settle, run over a stand-in window: whichever of `load` and
// the slice's timer wins, the other is disarmed, so the probe runs once per call. The page-port half
// (deadlines, commits, the url told) is `e2e-a11y-run.test.ts`; the real browser, `e2e-a11y.e2e`.

import { describe, expect, test } from 'bun:test';
import { settleExpression } from './e2e-a11y-settle';

/** A loading document whose `load` and timer the test fires by hand, counting every probe run. */
const loadingWindow = () => {
  const listeners = new Map<string, () => void>();
  const timers = new Map<number, () => void>();
  let probes = 0;
  const document = { readyState: 'loading' };
  const run = new Function(
    'document',
    'performance',
    'location',
    'addEventListener',
    'removeEventListener',
    'setTimeout',
    'clearTimeout',
    'probe',
    `return ${settleExpression('probe()', 1000)};`,
  );
  const answer: unknown = run(
    document,
    { timeOrigin: 1 },
    { href: 'http://app.test/feed' },
    (type: string, listener: () => void) => listeners.set(type, listener),
    (type: string) => listeners.delete(type),
    (callback: () => void) => {
      timers.set(timers.size + 1, callback);
      return timers.size;
    },
    (id: number) => timers.delete(id),
    () => {
      probes += 1;
      return '{}';
    },
  );
  return { answer, document, listeners, timers, probes: () => probes };
};

describe('the settle, in the page', () => {
  test('a load that wins disarms the timer: the probe runs once', async () => {
    const page = loadingWindow();
    page.document.readyState = 'complete';
    page.listeners.get('load')?.();
    await page.answer;
    expect(page.timers.size).toBe(0);
    for (const fire of page.timers.values()) fire();
    expect(page.probes()).toBe(1);
  });

  test('a slice that runs out removes its load listener: a later load reruns nothing', async () => {
    const page = loadingWindow();
    for (const fire of page.timers.values()) fire();
    expect(JSON.parse(String(await page.answer))).toEqual({
      complete: false,
      origin: 1,
      href: 'http://app.test/feed',
    });
    expect(page.listeners.size).toBe(0);
    expect(page.probes()).toBe(0);
  });
});
