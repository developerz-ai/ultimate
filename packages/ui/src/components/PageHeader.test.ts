// The bar of a page header on a narrow screen, as its stylesheet has it. In Chrome, at 320px:
// `packages/cli/e2e/ui-mobile-frame.e2e.test.ts`.

import { expect, test } from 'bun:test';

test('the actions wrap where the bar is narrower than all of them in a row', async () => {
  const sheet = await Bun.file(new URL('PageHeader.module.scss', import.meta.url)).text();
  const actions = /^\.actions \{\n([\s\S]*?)\n\}/m.exec(sheet)?.[1] ?? '';
  expect(actions).toContain('flex-wrap: wrap;');
  // A box that never shrinks is as wide as one row of them, and the wrap above cannot happen.
  expect(actions).toContain('flex: 0 1 auto;');
});
