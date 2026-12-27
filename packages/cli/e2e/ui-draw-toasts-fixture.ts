// The pages `ui-draw-toasts.e2e.test.ts` opens: the same two server-drawn regions, kept once by
// `drawToasts` and once by `Toaster` on Solid, each an island of its own.

/** Both leave their queues on `window`, so a test shows the same toast on each. */
const SHARED = `
const note = (el) => JSON.parse(el.closest('[data-note]')?.dataset.note ?? 'null');
const expose = (polite, alerts) => Object.assign(window, { __polite: polite, __alerts: alerts });
`;

export const PLAIN_ISLAND = `import { drawToasts, toastStore } from '@ultimat3/ui';
${SHARED}
export function mount(el: HTMLElement): () => void {
  const stores = [toastStore(), toastStore()];
  expose(...stores);
  const stops = [...el.querySelectorAll('section')].map((region, at) =>
    drawToasts(region, { store: stores[at], dismissLabel: 'Dismiss' }),
  );
  const first = note(el);
  if (first !== null) stores[0].show(first);
  return () => stops.forEach((stop) => stop());
}
`;

export const SOLID_ISLAND = `import {
  createContext,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  untrack,
  useContext,
} from 'solid-js';
import { render } from '@solidjs/web';
import { mountOver } from '@ultimat3/render/client';
import { setSolidRuntime, Toaster, toastStore } from '@ultimat3/ui';
${SHARED}
export function mount(el: HTMLElement): () => void {
  setSolidRuntime({ createContext, useContext, createSignal, createMemo, createEffect, onCleanup, createRoot, getOwner, runWithOwner, untrack });
  const stores = [toastStore(), toastStore()];
  expose(...stores);
  const dispose = mountOver(el, (root) =>
    render(
      () => (
        <>
          <Toaster store={stores[0]} label="Notifications" dismissLabel="Dismiss" />
          <Toaster
            store={stores[1]}
            label="Alerts"
            dismissLabel="Dismiss"
            politeness="assertive"
            placement="block-start-inline-end"
          />
        </>
      ),
      root,
    ),
  );
  const first = note(el);
  if (first !== null) stores[0].show(first);
  return dispose;
}
`;

/**
 * The page as a write answers it: its note on the region's host, read by the island. `__mounted` is
 * how many toasts were on the page when `mount()` returned. A bar stands at each edge, one higher
 * than the other: a region that measures none, or the other one's, rests somewhere else.
 */
export const documentFor = (page: {
  readonly url: string;
  readonly css: string;
  readonly regions: string;
  readonly note: string;
}): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>toasts</title><style>${page.css}</style>
<script>
window.__errors = [];
addEventListener('error', (event) => window.__errors.push(String(event.message)));
addEventListener('unhandledrejection', (event) => window.__errors.push(String(event.reason)));
</script></head>
<body><div data-edge-bar style="position:fixed;inset:0 0 auto;block-size:48px"></div>
<div data-edge-bar style="position:fixed;inset:auto 0 0;block-size:80px"></div>
<main style="padding-block-start:64px"><button id="before">Before</button></main>
<div data-note="${Bun.escapeHTML(page.note)}"><div id="toasts">${page.regions}</div></div>
<script type="module">
import(${JSON.stringify(page.url)})
  .then((island) => {
    window.__stop = island.mount(document.getElementById('toasts'));
    window.__mounted = document.querySelectorAll('#toasts li').length;
  })
  .catch((error) => window.__errors.push(String(error && error.stack ? error.stack : error)))
  .finally(() => { window.__done = true; });
</script></body></html>`;
