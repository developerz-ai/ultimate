// The island-budgets codemod: a page still carrying the block `x new` wrote up to 33.1.4 takes
// today's, in the app's own style, and a test that pins the figure moves with it. An author's
// budget, or one they raised, is theirs.

import { describe, expect, test } from 'bun:test';
import { RESOURCE_PAGE_BUDGET_BLOCK } from '../templates/resource-page';
import { DASHBOARD_BUDGET_BLOCK } from '../templates/scaffold-dashboard-shared';
import { DASHBOARD_MOTION_BUDGET_BLOCK } from '../templates/shapes/dashboard-motion';
import { OFFLINE_BUDGET } from '../templates/shapes/offline';
import { memoryCodemodApp } from './codemod';
import { codemod } from './island-budgets';
import { DASHBOARD_33_1, DASHBOARD_MOTION_33_1, RESOURCE_33_1 } from './shipped-budgets-fixture';

const PAGE = 'apps/web/app/dashboard/page.tsx';
const TEST = 'apps/web/app/dashboard/page.test.ts';
/** Today's offline block less the raise 33.2.0 added: the one 32.0.0 to 33.1.4 wrote. */
const OFFLINE_33_1 = OFFLINE_BUDGET.replace(
  / {2}\/\/ raised 182kb [\s\S]*?(?= {2}budget:)/,
  '',
).replace(/js: '\d+kb'/, "js: '182kb'");

const page = (block: string): string =>
  `export const config = defineRoute({\n  render: 'stream',\n${block}\n  meta: () => ({}),\n});\n`;
const pinned = (figure: string): string => `expect(page.config.budget.js).toBe('${figure}');\n`;
const figureOf = (block: string): string => /js: '(\d+kb)'/.exec(block)?.[1] ?? '';

describe('unit · codemod island-budgets', () => {
  test.each([
    ['the dashboard', DASHBOARD_33_1, DASHBOARD_BUDGET_BLOCK],
    ['the dashboard shape', DASHBOARD_MOTION_33_1, DASHBOARD_MOTION_BUDGET_BLOCK],
    ['a resource page', RESOURCE_33_1, RESOURCE_PAGE_BUDGET_BLOCK],
    ['the offline shape', OFFLINE_33_1, OFFLINE_BUDGET],
  ])('%s: today’s block, once, and the test that pins the figure', async (_page, old, today) => {
    const app = memoryCodemodApp({ [PAGE]: page(old), [TEST]: pinned(figureOf(old)) });
    expect(await codemod.run(app)).toEqual({ changed: [PAGE, TEST], skipped: [] });
    expect(app.files).toEqual({ [PAGE]: page(today), [TEST]: pinned(figureOf(today)) });
    expect(Number.parseInt(figureOf(today), 10)).toBeGreaterThan(
      Number.parseInt(figureOf(old), 10),
    );
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  // No room, and the next Bun patch or framework minor reds an app nobody edited: this codemod again.
  test.each([
    ['the dashboard', DASHBOARD_BUDGET_BLOCK],
    ['the dashboard shape', DASHBOARD_MOTION_BUDGET_BLOCK],
    ['a resource page', RESOURCE_PAGE_BUDGET_BLOCK],
    ['the offline shape', OFFLINE_BUDGET],
  ])('%s: today’s figure is its measurement and 2 to 5 kB of room', (_page, block) => {
    const measured = [...block.matchAll(/measured: ([\d,]+) B/g)].at(-1)?.[1]?.replaceAll(',', '');
    const room = Number.parseInt(figureOf(block), 10) * 1024 - Number(measured);
    expect(room).toBeGreaterThan(2_000);
    expect(room).toBeLessThan(5_000);
  });

  test('an app that indents by tabs and quotes with " keeps both', async () => {
    const styled = (text: string): string =>
      text
        .replaceAll(/^(?: {2})+/gm, (blank) => '\t'.repeat(blank.length / 2))
        .replaceAll(/'(\d+kb)'/g, '"$1"');
    const app = memoryCodemodApp({
      [PAGE]: styled(page(DASHBOARD_33_1)),
      [TEST]: styled(pinned('60kb')),
    });
    expect((await codemod.run(app)).changed).toEqual([PAGE, TEST]);
    expect(app.files[PAGE]).toBe(styled(page(DASHBOARD_BUDGET_BLOCK)));
    expect(app.files[TEST]).toBe(styled(pinned(figureOf(DASHBOARD_BUDGET_BLOCK))));
  });

  test.each([
    ['raised it', DASHBOARD_33_1.replace('60kb', '71kb')],
    ['lowered it', DASHBOARD_33_1.replace('60kb', '58kb')],
    ['wrote why above it', DASHBOARD_33_1.replace('  budget:', '  // ours: the chart.\n  budget:')],
    ['reworded it', DASHBOARD_33_1.replace('issue #490', 'an issue')],
    ['wrote their own', "  budget: { js: '60kb' },"],
    ['named params', DASHBOARD_33_1.replace("'60kb'", "'60kb', params: { id: '1' }")],
  ])('an author who %s keeps the page and its test', async (_what, block) => {
    const files = { [PAGE]: page(block), [TEST]: pinned('60kb') };
    const app = memoryCodemodApp({ ...files });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files).toEqual(files);
  });

  test('a page test that pins another figure is the author’s', async () => {
    const app = memoryCodemodApp({ [PAGE]: page(DASHBOARD_33_1), [TEST]: pinned('50kb') });
    expect((await codemod.run(app)).changed).toEqual([PAGE]);
    expect(app.files[TEST]).toBe(pinned('50kb'));
  });

  test('it runs on a hop from any 33.1, which solid-2-budgets does not', () => {
    expect(codemod.since).toBe('33.2.0');
  });
});
