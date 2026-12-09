// The solid-2-budgets codemod: the scaffold's own budget block, as a 31.x `x new` wrote it, takes
// today's figure and its test with it; an author's budget, or one already past today's, stays.

import { describe, expect, test } from 'bun:test';
import { RESOURCE_PAGE_BUDGET, RESOURCE_PAGE_MEASURED } from '../templates/resource-page';
import { OFFLINE_BUDGET } from '../templates/shapes/offline';
import { memoryCodemodApp } from './codemod';
import { codemod } from './solid-2-budgets';

const PAGE = 'apps/web/app/posts/page.tsx';
const TEST = 'apps/web/app/posts/page.test.ts';
const old = `  // measured: 158,171 B (\`bunx x verify --only budgets\`, Bun 1.4.4, 2026-11-16) — the page boot
  // 84,606 + the form island 72,293 + inline scripts 1,272. why: the form writes through
  // \`@ultimat3/realtime\`'s outbox, so this page loads the page boot (the record store and the
  // IndexedDB outbox that replays a write made offline) beside the form; the default form's
  // transport-only island was 64,167 B. A raise states its own measured bytes and why here, in the
  // same diff (\`X_BUDGET_EXCEEDED\`).
  // raised 155kb → 156kb, measured: 158,737 B (2026-11-17) — the page boot 84,889 + the island
  // 72,576 + inline 1,272. why: +12 B in each chunk, \`uuidV7\` minting at timestamp 0 for a clock
  // before 1970 (it used to throw), in core's ids, which both chunks carry.
  budget: { js: '156kb' },`;

/** The block 31.4.0's `x new` wrote, verbatim. */
const block = (measured: string, budget: string): string =>
  [
    `  // measured: ${measured} (\`x build --target static\`, Bun 1.4.4) — the form island and the`,
    "  // `visible` runtime. why: the form is Solid, @ultimat3/ui's Form/Input/Button and the transport.",
    '  // A raise states its own measured bytes and why here, in the same diff (`X_BUDGET_EXCEEDED`).',
    `  budget: { js: '${budget}' },`,
  ].join('\n');

const page = (budgetBlock: string): string =>
  `export const config = defineRoute({\n  render: 'dynamic',\n${budgetBlock}\n});\n`;
const pinned = (budget: string): string =>
  `unitTest('budgeted', () => {\n  expect(page.config.budget.js).toBe('${budget}');\n});\n`;

describe('codemod · solid-2-budgets', () => {
  test('is a codemod of the major', () => {
    expect(codemod.id).toBe('solid-2-budgets');
    expect(codemod.since).toBe('32.0.0');
  });

  test("the scaffold's resource block takes today's figure, and its test the same", async () => {
    const app = memoryCodemodApp({
      [PAGE]: page(block('64,167 B', '66kb')),
      [TEST]: pinned('66kb'),
    });
    expect(await codemod.run(app)).toEqual({ changed: [PAGE, TEST], skipped: [] });
    expect(app.files[PAGE]).toBe(page(block(RESOURCE_PAGE_MEASURED, RESOURCE_PAGE_BUDGET)));
    expect(app.files[TEST]).toBe(pinned(RESOURCE_PAGE_BUDGET));
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test("the offline shape's block, with the raises written under it, is today's whole", async () => {
    const app = memoryCodemodApp({ [PAGE]: page(old), [TEST]: pinned('156kb') });
    await codemod.run(app);
    expect(app.files[PAGE]).toBe(page(OFFLINE_BUDGET));
    expect(app.files[TEST]).toBe(pinned('182kb'));
  });

  test('keeps offline caps and measurements the app edited', async () => {
    for (const edited of [
      old.replace("'156kb'", "'160kb'"),
      old.replace('  budget:', '  // Custom measurement from our build.\n  budget:'),
    ]) {
      const app = memoryCodemodApp({ [PAGE]: page(edited), [TEST]: pinned('156kb') });
      expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
      expect(app.files[PAGE]).toBe(page(edited));
      expect(app.files[TEST]).toBe(pinned('156kb'));
    }
  });

  test("an author's own budget, or one past today's, is left alone", async () => {
    const own = page("  // ours: the chart island.\n  budget: { js: '40kb' },");
    const past = page(block('120,000 B', '128kb'));
    const app = memoryCodemodApp({ [PAGE]: own, 'apps/web/app/big/page.tsx': past });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files[PAGE]).toBe(own);
    expect(app.files['apps/web/app/big/page.tsx']).toBe(past);
  });
});
