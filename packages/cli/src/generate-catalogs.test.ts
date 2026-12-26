// The i18n catalogs a `x g` run writes: which locales get a file, how two generators contributing
// to one locale merge, and which locale strings are refused outright. Split from the emitted-output
// tests because a catalog is read back through `@ultimat3/i18n` rather than asserted as text — that
// reader IS the assertion, so these tests need a vocabulary the others do not.

import { describe, expect, test } from 'bun:test';
import { catalogKeys, loadCatalog } from '@ultimat3/i18n';
import { generate } from './cmd-generate';
import type { GeneratedFile, GeneratedJsonFile } from './templates';
import { thrownBy } from './thrown-by-fixture';

/**
 * A generated catalog read exactly as the app reads it. `loadCatalog` is the assertion, not a
 * convenience: it refuses the flat dot-key form, so a generator that emitted one would fail every
 * catalog test here instead of shipping a file that only breaks at the app's first boot.
 */
const catalogOf = (contents: string | undefined): Record<string, string> => ({
  ...loadCatalog(JSON.parse(contents ?? '{}')),
});
const catalogKeysOf = (contents: string | undefined): string[] => catalogKeys(catalogOf(contents));

/**
 * The catalog for a locale, found by the DISCRIMINANT and not only by the path. `merge: 'json'` is
 * what makes a catalog merge into the file already on disk instead of overwriting it, and it is
 * also what types `contents` as a plain `string` — `GeneratedSourceFile.contents` admits raw bytes
 * for `x new`'s PNG icon, so nothing that carries bytes can reach `JSON.parse` through here.
 */
const catalogFile = (
  files: readonly GeneratedFile[],
  locale: string,
): GeneratedJsonFile | undefined =>
  files.find(
    (file): file is GeneratedJsonFile =>
      file.merge === 'json' && file.path === `packages/i18n/catalogs/${locale}.json`,
  );

describe('unit · the catalogs x g writes', () => {
  test('a route ships an i18n catalog entry rather than a hardcoded string', () => {
    const files = generate({ kind: 'route', name: 'pricing', surface: 'site' });
    const catalog = files.find((file) => file.path.endsWith('.json'));
    expect(catalog?.path).toBe('packages/i18n/catalogs/en.json');
    const page = files.find((file) => file.path.endsWith('page.tsx'));
    expect(page?.contents).toContain("t('app.pricing.title')");
  });

  test('a resource ships the form as an ISLAND, its i18n keys, and no component nothing renders', () => {
    const files = generate({ kind: 'resource', name: 'invoice' });
    const paths = files.map((file) => file.path);
    // The list and the card only their own test imported are gone: the page renders a DataTable.
    expect(paths.filter((path) => /\/invoice\/ui(?:\.tsx|\.test\.ts|\/)/.test(path))).toEqual([]);
    // The form is a CLIENT entry now, not a component: `*.island.tsx` is the only name the island
    // build discovers, and a plain `.tsx` holding a signal and an `onSubmit` was compiled by nobody
    // — `renderComponent` dropped both handlers and read the signal once, as `''` (#248).
    expect(paths).toContain('apps/web/app/invoice/invoice-form.island.tsx');
    expect(paths).not.toContain('apps/web/app/invoice/ui/invoice-form.tsx');
    expect(catalogKeysOf(catalogFile(files, 'en')?.contents)).toContain('app.invoice.empty');
  });

  test('a resource takes every configured locale, merging the slice and its route into one file', () => {
    const files = generate({ kind: 'resource', name: 'invoice', locales: ['en', 'es'] });
    const paths = files.map((file) => file.path);
    const catalogPaths = paths.filter((path) => path.startsWith('packages/i18n/catalogs/'));
    // Exactly one file per locale: resourceFiles' own catalogSource and the routeFiles call inside
    // it both target packages/i18n/catalogs/<locale>.json, and dedupe() merges rather than dupes.
    expect(catalogPaths.toSorted()).toEqual([
      'packages/i18n/catalogs/en.json',
      'packages/i18n/catalogs/es.json',
    ]);
    for (const locale of ['en', 'es']) {
      const keys = catalogKeysOf(catalogFile(files, locale)?.contents);
      // The slice's own key (catalogSource) and the route's (routeFiles, for the /invoices page)
      // both survive the merge — this is the union, not whichever generator happened to run first.
      // Both live under `app`, so a shallow spread would keep exactly one of them.
      expect(keys).toContain('app.invoice.empty');
      expect(keys).toContain('app.invoices.title');
    }
  });

  test('a route takes the configured locales too, not just a resource', () => {
    const files = generate({
      kind: 'route',
      name: 'pricing',
      surface: 'site',
      locales: ['en', 'es'],
    });
    const paths = files.map((file) => file.path);
    expect(paths).toContain('packages/i18n/catalogs/en.json');
    expect(paths).toContain('packages/i18n/catalogs/es.json');
  });

  test('the catalog carries the keys the admin derives for the table', () => {
    // Emitted whether or not --admin was passed: the entity is an admin screen once it is in the
    // handle, and that screen reads `admin.<table>.title` and a label per column. The derivation
    // itself is pinned against a real `defineAdmin()` in `templates/admin-catalog.test.ts`.
    for (const admin of [false, true]) {
      const files = generate({ kind: 'resource', name: 'invoice', admin });
      const catalog = catalogOf(catalogFile(files, 'en')?.contents);
      expect(catalog['admin.invoices.title']).toBe('Invoices');
      expect(catalog['admin.invoices.field.createdAt']).toBe('Created at');
      // The kebab name is not the admin's key: a title under it is a label nothing reads.
      expect(catalog['admin.invoice.title']).toBeUndefined();
    }
  });

  test('a locale that is really a path never becomes a catalog file', () => {
    const failure = thrownBy(() =>
      generate({ kind: 'resource', name: 'invoice', locales: ['../../../../tmp'] }),
    );
    expect(failure.code).toBe('X_SCAFFOLD_PATH_ESCAPE');
    expect(failure.fix).toBe('x g resource <name> --locales=en,es');
    // Same guard on the route generator, which owns the other half of the catalogs.
    expect(thrownBy(() => generate({ kind: 'route', name: 'pricing', locales: ['..'] })).code).toBe(
      'X_SCAFFOLD_PATH_ESCAPE',
    );
  });

  test('a locale that is not a BCP-47 tag is refused rather than silently dropped', () => {
    const failure = thrownBy(() =>
      generate({ kind: 'resource', name: 'invoice', locales: ['en_US'] }),
    );
    expect(failure.code).toBe('X_CLI_BAD_FLAG');
    expect(failure.cause).toContain('en_US');
  });

  test('locales are canonicalized and deduped once, for every catalog a run emits', () => {
    const files = generate({
      kind: 'resource',
      name: 'invoice',
      locales: [' EN ', 'en', 'zh-Hant'],
    });
    const catalogs = files
      .map((file) => file.path)
      .filter((path) => path.startsWith('packages/i18n/catalogs/'));
    expect(catalogs.toSorted()).toEqual([
      'packages/i18n/catalogs/en.json',
      'packages/i18n/catalogs/zh-hant.json',
    ]);
  });
});
