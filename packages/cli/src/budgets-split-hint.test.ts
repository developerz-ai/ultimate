// The split-build hint on `X_BUDGET_EXCEEDED`: named only where a page loads two or more islands
// built apart, never under `islands.sharedChunks`, never for one island alone.

import { describe, expect, test } from 'bun:test';
import type { RouteFact } from '@ultimat3/manifest';
import { buildManifest } from '@ultimat3/manifest';
import type { RouteStats } from './budgets';
import { checkBudgets } from './budgets';
import { islandEntriesOf, splitBuildHint } from './budgets-split-hint';

const dashboard: RouteFact = { url: '/dashboard', render: 'ssr', budget: { js: '100kb' } };

/** A frame page: two islands built apart, beside the router and a vendor nobody built here. */
const apart: RouteStats = {
  path: '/dashboard',
  jsBytes: 134_588,
  charged: [
    { url: '/islands/palette-901c634d.js', bytes: 65_325 },
    { url: '/islands/theme-toggle-4e5b9395.js', bytes: 36_466 },
    { url: '/_x/assets/navigation/bbc9f64d.js', bytes: 32_797 },
  ],
};

const fixOf = (row: RouteStats, sharedChunks = false) =>
  checkBudgets(
    buildManifest({ app: { name: 'fixture', version: '1.0.0' }, routes: [dashboard] }),
    { routes: [row] },
    [],
    () => 'apps/web/app/dashboard/page.tsx',
    { sharedChunks },
  )[0]?.fix ?? '';

describe('the split-build hint', () => {
  test('two islands built apart: the fix names sharedChunks and the islands', () => {
    expect(fixOf(apart)).toContain(
      '; or islands: { sharedChunks: true } in app.config.ts — this page loads 2 islands (palette, theme-toggle)',
    );
  });

  test('already one split build, or one island: no hint, the fix is as before', () => {
    const plain = fixOf({ ...apart, charged: apart.charged?.slice(0, 1) ?? [] });
    expect(plain).toEndWith("move the heavy import behind hydrate: 'interaction'");
    // The overage is still found, and its fix is the plain one: only the hint is withheld.
    expect(fixOf(apart, true)).toBe(plain.replace('65kb', '132kb').replace('65325', '134588'));
    const one: RouteStats = { ...apart, charged: apart.charged?.slice(0, 1) ?? [] };
    expect(fixOf(one)).not.toContain('sharedChunks');
    expect(fixOf(one)).toEndWith("move the heavy import behind hydrate: 'interaction'");
  });

  // Two islands on exactly the same routes are one split build: their shared chunk says so.
  test('islands of one group, by route: no hint', () => {
    const grouped: RouteStats = {
      ...apart,
      charged: [...(apart.charged ?? []), { url: '/islands/chunk-09364c75.js', bytes: 34_539 }],
    };
    expect(fixOf(grouped)).not.toContain('sharedChunks');
    expect(fixOf(grouped)).toContain("set budget: { js: '132kb' }");
  });

  test('a shared chunk and the Solid vendor are no island; a row with no breakdown has none', () => {
    expect(
      islandEntriesOf([
        { url: '/islands/chunk-09364c75.js', bytes: 1 },
        { url: '/islands/vendor-solid-0a1b2c3d.js', bytes: 1 },
        { url: '/islands/ui-push-button-c973ed3a.js', bytes: 1 },
      ]),
    ).toEqual(['ui-push-button']);
    expect(splitBuildHint(undefined, false)).toBe('');
  });
});
