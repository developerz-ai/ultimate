// What a toast region costs a page that carries no Solid, measured with `ui-barrel-bytes.test.ts`'s
// ruler (`ui-bytes-fixture.ts`): `drawToasts` and its queue reach neither the runtime adapter nor
// the error registry, and stay under a ceiling. `Toaster` is the control: it reaches both.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path API.
import { resolve } from 'node:path';
import { chunkBytes, cleanFixtures, islandOf, specifier, UI_SRC } from './ui-bytes-fixture';

afterAll(cleanFixtures);

const NAMES = ['drawToasts', 'toastStore'] as const;

/** Everything of this package the region may retain, so a new import is refused by its name. */
const OWN_MODULES: readonly string[] = [
  'a11y.ts',
  'components/button-classes.ts',
  'components/draw-toasts.ts',
  'index.ts',
  'toast/edge-bars.ts',
  'toast/toast-state.ts',
  'toast/toast-store.ts',
].map((module) => resolve(UI_SRC, module));

/** Measured 2026-12-25: 5,661 B, and `Toaster` with its Solid is past 40 kB. A tenth on top. */
const CEILING_BYTES = 6_250;

describe('a toast region without Solid', () => {
  test('retains its own modules and no other package', async () => {
    const [plain, solid] = await Promise.all([
      islandOf('draw-toasts', NAMES),
      islandOf('toaster', ['Toaster', 'toastStore']),
    ]);
    const modules = plain.modules.filter((path) => !path.endsWith('.module.scss'));
    expect(modules).toContain(resolve(UI_SRC, 'components/draw-toasts.ts'));
    expect(modules.filter((path) => !OWN_MODULES.includes(path))).toEqual([]);
    for (const heavy of ['theme/solid-adapter.ts', 'errors.ts']) {
      expect(solid.modules).toContain(resolve(UI_SRC, heavy));
    }
  }, 30_000);

  test(`stays under ${String(CEILING_BYTES)} B minified`, async () => {
    const bytes = await chunkBytes(
      'draw-toasts-bytes',
      `import { ${NAMES.join(', ')} } from '${specifier('index')}';\nexport const held = [${NAMES.join(', ')}];\n`,
    );
    expect(bytes).toBeLessThanOrEqual(CEILING_BYTES);
  }, 30_000);
});
