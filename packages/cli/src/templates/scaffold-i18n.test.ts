import { describe, expect, test } from 'bun:test';
import {
  auditCatalogs,
  extractKeys,
  FRAMEWORK_CATALOG,
  loadCatalog,
  mergeExtractions,
} from '@ultimat3/i18n';
import { APP_KEY_SHAPES } from '../i18n-app-key-shapes';
import { runtimeKeyPatterns } from '../i18n-audit';
import { scaffoldVariants } from '../scaffold-fixture';
import type { GeneratedFile } from './naming';
import { names } from './naming';
import { dashboardFiles } from './scaffold-dashboard';
import { i18nFiles, i18nIndex } from './scaffold-i18n';

/**
 * Each shipped locale's keys that no file of the app reads, by the extractor of `x i18n check`: a key
 * in a comment is no call. Tests are left out: a generated one spells the keys of the page it
 * renders, so the page could stop calling `t()` and the key still counted as used.
 */
const unread = (files: readonly GeneratedFile[]): Readonly<Record<string, readonly string[]>> => {
  const extraction = mergeExtractions(
    ...files
      .filter(({ path }) => /(?<!\.test)\.tsx?$/.test(path) && !path.startsWith('guards/'))
      .map(({ path, contents }) => extractKeys(String(contents), path, APP_KEY_SHAPES)),
  );
  const catalogs = Object.fromEntries(
    files.flatMap(({ path, contents }) => {
      const locale = /^packages\/i18n\/catalogs\/([\w-]+)\.json$/.exec(path)?.[1];
      return locale === undefined ? [] : [[locale, loadCatalog(JSON.parse(String(contents)))]];
    }),
  );
  // The framework's to read: the admin's screens, and its components' words in the app's own.
  const framework = (key: string): boolean =>
    key in FRAMEWORK_CATALOG || /^admin\.[a-z_]+\.(?:title$|field\.)/.test(key);
  const ignoreUnused = runtimeKeyPatterns(extraction);
  return Object.fromEntries(
    auditCatalogs({ extraction, catalogs, ignoreUnused }).locales.map(({ locale, unused }) => [
      locale,
      unused.filter((key) => !framework(key)),
    ]),
  );
};

describe('unit · the generated app catalog index', () => {
  test('one locale renders the shape x new has always scaffolded', () => {
    const source = i18nIndex(['en']);
    expect(source).toContain("import en from '../catalogs/en.json';");
    expect(source).toContain('locales: { en } });');
    expect(source).toContain('export type AppCatalog = typeof en;');
  });

  test('every locale on disk is imported and registered, not just the ones a run asked for', () => {
    const source = i18nIndex(['en', 'es']);
    expect(source).toContain("import en from '../catalogs/en.json';");
    expect(source).toContain("import es from '../catalogs/es.json';");
    expect(source).toContain('locales: { en, es }');
  });

  test('a locale tag that is not a valid JS identifier gets a camelCase binding and a quoted key', () => {
    const source = i18nIndex(['en', 'zh-hant']);
    // The import path names the real file on disk — the locale tag, not the binding.
    expect(source).toContain("import zhHant from '../catalogs/zh-hant.json';");
    // `defineCatalogs` resolves the locale from the object key, so the tag has to survive quoted.
    expect(source).toContain("locales: { en, 'zh-hant': zhHant }");
  });

  // Row p: `en` was FORCED into every index, so an app whose catalogs hold no `en.json` got an
  // import of a file it does not have. `en` leads when it is there; otherwise the first tag does.
  test('en is first when the app has it, and never imported when it does not', () => {
    expect(i18nIndex(['es', 'en'])).toContain('locales: { en, es }');
    expect(i18nIndex(['es'])).toContain("defineCatalogs({ default: 'es', locales: { es } })");
    expect(i18nIndex(['es'])).not.toContain('en.json');
  });

  test('locales are ordered deterministically so a diff shows only the locale a run actually added', () => {
    expect(i18nIndex(['es', 'fr', 'en'])).toContain('locales: { en, es, fr }');
    expect(i18nIndex(['fr', 'es', 'en'])).toContain('locales: { en, es, fr }');
  });

  test('the emitted module is parseable TypeScript for one locale or several', () => {
    for (const locales of [['en'], ['en', 'es'], ['en', 'zh-hant']]) {
      expect(() =>
        new Bun.Transpiler({ loader: 'ts' }).transformSync(i18nIndex(locales)),
      ).not.toThrow();
    }
  });

  test('the catalog carries every key the shell and the hero read', () => {
    const files = i18nFiles(names('demo'), '1.0.0');
    const catalog = files.find((file) => file.path === 'packages/i18n/catalogs/en.json');
    const parsed = JSON.parse(String(catalog?.contents)) as Record<string, Record<string, unknown>>;
    const family = (name: string, child: string): Record<string, unknown> =>
      (parsed[name]?.[child] ?? {}) as Record<string, unknown>;
    // One key per family is enough to prove the family landed; the emitted i18n gate proves the rest.
    expect(parsed['shell']?.['brand']).toBe('Demo');
    expect(parsed['shell']?.['footer']).toBeDefined();
    expect(family('site', 'home')['headline']).toBeDefined();
    expect(family('site', 'home')['f3Body']).toBeDefined();
  });

  // The page reads a TYPED catalog (`useT()` over `typeof en`), so a key it renders that the catalog
  // lacks is a compile error in the generated app — found here, not on a stranger's first `check`.
  test('every app.dashboard key either dashboard renders is in the catalog', () => {
    for (const example of [true, false]) {
      const files = dashboardFiles(names('demo'), example);
      const catalog = files.find((file) => file.path === 'packages/i18n/catalogs/en.json');
      const parsed = JSON.parse(String(catalog?.contents)) as {
        app?: { dashboard?: Record<string, unknown> };
      };
      const known = new Set(Object.keys(parsed.app?.dashboard ?? {}));
      const page = files.find((file) => file.path.endsWith('dashboard/page.tsx'));
      const read = [...String(page?.contents).matchAll(/t\('app\.dashboard\.(\w+)'\)/g)].map(
        (match) => match[1] ?? '',
      );
      expect(read.length).toBeGreaterThan(5);
      expect(read.filter((key) => !known.has(key))).toEqual([]);
    }
  });

  // `x i18n check` listed 13 keys of the other dashboard, and two of an admin home nothing draws, as
  // "never used" in every new app. What the framework reads itself, `cmd-i18n.ts` leaves out too.
  test('no scaffold writes a key none of its own files reads, in any locale it ships', () => {
    const variants = scaffoldVariants();
    for (const { name, files } of variants) {
      // Not defaulted: a scaffold with no English catalog has no `en` here, and is red.
      const { en, ...rest } = unread(files);
      expect({ name, en, rest }).toEqual({ name, en: [], rest: 'es' in rest ? { es: [] } : {} });
    }
    expect(variants.some(({ files }) => 'es' in unread(files))).toBe(true);
  });

  test('a key only a comment names, or only the second catalog has, is one nothing reads', () => {
    const files = scaffoldVariants().find((variant) => 'es' in unread(variant.files))?.files ?? [];
    const edited = files.map((file) => {
      const text = String(file.contents);
      if (file.path === 'apps/web/site/page.tsx') {
        return { ...file, contents: `// t('left.over')\n${text}` };
      }
      if (!file.path.endsWith('catalogs/es.json')) return file;
      const catalog = { ...(JSON.parse(text) as object), left: { over: 'Sobra' } };
      return { ...file, contents: JSON.stringify(catalog) };
    });
    expect(unread(edited)).toEqual({ en: [], es: ['left.over'] });
  });

  test('i18nFiles still scaffolds the single-locale shape at x new time', () => {
    const files = i18nFiles(names('demo'), '1.0.0');
    const index = files.find((file) => file.path === 'packages/i18n/src/index.ts');
    expect(index?.contents).toBe(i18nIndex(['en']));
  });
});
