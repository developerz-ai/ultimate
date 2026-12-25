// `drawToasts` from `@ultimat3/ui` in an island, built as `x build` builds it and mounted in the DOM
// an app's own island tests get: it runs there, and its chunk carries no UI runtime.

import { expect, test } from 'bun:test';
import { mountIsland } from '@ultimat3/testing';
import { buildIslands } from './island-bundle';
import { fixtureAppRoot } from './templates/island-fixture';

const FILE = 'apps/web/site/toasts.island.tsx';
const ISLAND = `import { drawToasts, toastStore } from '@ultimat3/ui';

export function mount(el: HTMLElement, props: { readonly message: string }): () => void {
  const region = el.querySelector('section') as HTMLElement;
  const store = toastStore();
  const stop = drawToasts(region, { store, dismissLabel: 'Dismiss' });
  store.show({ message: props.message, dwell: 'sticky' });
  return () => {
    stop();
    store.stop();
  };
}
`;
const SHELL =
  '<section aria-label="Notifications"><ol aria-live="polite" aria-atomic="false"></ol></section>';

/** The island above with the class names of its three sheets, and no more: 7,511 B on 2026-12-25, and a tenth. */
const CEILING_BYTES = 8_250;

test('an island of drawToasts alone shows, closes and stops, in a chunk with no Solid', async () => {
  using app = await fixtureAppRoot('ui-toasts', [{ path: FILE, contents: ISLAND }]);
  const mounted = await mountIsland({
    build: buildIslands,
    root: app.path,
    file: FILE,
    props: { message: 'Saved' },
    shell: SHELL,
  });
  try {
    expect(mounted.text('ol[aria-live="polite"] li')).toContain('Saved');
    expect(mounted.fire('button[aria-label="Dismiss"]', 'click')).toBe(true);
    expect(mounted.all('li')).toHaveLength(0);
    expect(new TextEncoder().encode(mounted.code).byteLength).toBeLessThanOrEqual(CEILING_BYTES);
  } finally {
    mounted[Symbol.dispose]();
  }
}, 60_000);
