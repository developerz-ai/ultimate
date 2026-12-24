// Two visitors share one `isr` render. The one who started it closing the tab ends their own wait
// and nobody else's: whoever joined gets the page.

import { afterEach, expect, test } from 'bun:test';
import { ctxOf, runWithContext, throwIfAborted, useContext } from '@ultimat3/core';
import { clearRoutes, describePages, registerRoute } from './registry';
import { isrController } from './render-isr';
import type { RouteMetaFn } from './route';
import { defineRoute } from './route';

const meta = (() => ({ title: 'T', description: 'd'.repeat(60) })) as unknown as RouteMetaFn;

afterEach(() => clearRoutes());

test('the visitor who started an isr render leaves: the one who joined it still gets the page', async () => {
  registerRoute({
    file: 'apps/web/site/about/page.tsx',
    config: defineRoute({
      render: 'isr',
      revalidate: { ttl: '1h' },
      offline: 'precache',
      hydrate: 'never',
      meta,
    }),
  });
  const isr = isrController({ routes: describePages });
  const gate = Promise.withResolvers<void>();
  let renders = 0;
  const render = async (path: string): Promise<string> => {
    renders += 1;
    await gate.promise;
    // What a page's first read does once its visitor is gone.
    throwIfAborted(useContext());
    return `<p>${path}</p>`;
  };
  const visit = (signal: AbortSignal) =>
    runWithContext(ctxOf({ signal }), () => isr.serve('/about', render));

  const leaver = new AbortController();
  const left = visit(leaver.signal).then(
    () => 'served',
    () => 'gone',
  );
  const stayed = visit(new AbortController().signal);
  leaver.abort();
  gate.resolve();

  expect((await stayed).state).toBe('miss');
  expect(await left).toBe('gone');
  // The leaver's own, cut short, and one more for the visitor still there.
  expect(renders).toBe(2);
});
