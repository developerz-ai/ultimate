// The offline-budget codemod: /posts still carrying the block 33.2.0's `x new` wrote takes today's,
// and a test that pins the figure moves with it. A budget the app wrote or raised is its own.

import { describe, expect, test } from 'bun:test';
import { OFFLINE_BUDGET } from '../templates/shapes/offline';
import { memoryCodemodApp } from './codemod';
import { codemod } from './offline-budget';
import { OFFLINE_33_2 } from './shipped-budgets-fixture';

const PAGE = 'apps/web/app/posts/page.tsx';
const TEST = 'apps/web/app/posts/page.test.ts';

const page = (block: string): string =>
  `export const config = defineRoute({\n  render: 'stream',\n${block}\n  meta: () => ({}),\n});\n`;
const pinned = (figure: string): string => `expect(page.config.budget.js).toBe('${figure}');\n`;

describe('unit · codemod offline-budget', () => {
  test('the block 33.2.0 wrote takes today’s, once, and its test the figure', async () => {
    const app = memoryCodemodApp({ [PAGE]: page(OFFLINE_33_2), [TEST]: pinned('188kb') });
    expect(await codemod.run(app)).toEqual({ changed: [PAGE, TEST], skipped: [] });
    expect(app.files).toEqual({ [PAGE]: page(OFFLINE_BUDGET), [TEST]: pinned('191kb') });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test.each([
    ['raised it', OFFLINE_33_2.replace("'188kb'", "'200kb'")],
    ['wrote why above it', OFFLINE_33_2.replace('  budget:', '  // ours.\n  budget:')],
  ])('an author who %s keeps the page and its test', async (_what, block) => {
    const files = { [PAGE]: page(block), [TEST]: pinned('188kb') };
    const app = memoryCodemodApp({ ...files });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files).toEqual(files);
  });
});
