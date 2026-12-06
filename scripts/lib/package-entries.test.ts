// The values a re-export is measured against come from the packages themselves: every `exports`
// key of every `@ultimat3/*` manifest scanned, the static read equal to the runtime namespace, and
// a fix line aimed at the DECLARING package through its narrowest entry.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun has no temp-directory primitive; the fixture needs mkdtemp/mkdir/writeFile/rm.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
// why: Bun has no temp-root resolver equivalent to os.tmpdir().
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join or dirname primitive.
import { dirname, join } from 'node:path';
import * as coreIndex from '../../packages/core/src/index';
import * as corePage from '../../packages/core/src/page';
import {
  entriesOf,
  entryFor,
  homeOf,
  isPackageValue,
  PACKAGE_ENTRIES,
  packageOfPath,
  stemOf,
  substituteStem,
} from './package-entries';

const fixtures: string[] = [];

/** A real manifest on disk in a temporary root, so the glob and the scan are the shipped ones. */
const fixtureRoot = async (exports: Readonly<Record<string, string>>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'package-entries-'));
  fixtures.push(root);
  const pkg = join(root, 'packages', 'probe');
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@ultimat3/probe', exports }));
  for (const file of [
    'src/x/arrow/glyphs/arrow.ts',
    'src/arrow/glyphs/arrow.ts',
    'src/arrow.ts/glyphs/arrow.ts',
  ]) {
    await mkdir(join(pkg, dirname(file)), { recursive: true });
    await writeFile(join(pkg, file), 'export const iconArrow = 1;\n');
  }
  return root;
};

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('every entry every package publishes', () => {
  test('one entry per module `exports` key, for every @ultimat3 manifest', async () => {
    const glob = new Bun.Glob('packages/*/package.json');
    const expected: string[] = [];
    for (const path of glob.scanSync('.')) {
      const manifest = (await Bun.file(path).json()) as {
        readonly name: string;
        readonly exports?: Readonly<Record<string, string>>;
      };
      if (!manifest.name.startsWith('@ultimat3/')) continue;
      for (const [key, target] of Object.entries(manifest.exports ?? {})) {
        if (/\.tsx?$/.test(target) && !key.includes('*')) expected.push(`${manifest.name}${key}`);
      }
    }
    const found = PACKAGE_ENTRIES.filter((e) => !e.file.includes('/icons/')).map(
      (e) => `${e.pkg}${e.subpath}`,
    );
    expect(found.sort()).toEqual(expected.sort());
    expect(PACKAGE_ENTRIES.length).toBeGreaterThan(40);
  });

  test('a `*` key is expanded, one specifier per module it matches', () => {
    const icons = PACKAGE_ENTRIES.filter((e) => e.specifier.startsWith('@ultimat3/ui/icons/'));
    expect(icons.length).toBeGreaterThan(0);
    expect(icons.every((e) => !e.specifier.includes('*'))).toBe(true);
  });

  test('literal keys keep their one specifier, with no stem substituted', () => {
    expect(substituteStem('./src/index.ts', 'page')).toBe('./src/index.ts');
    expect(stemOf('./src/index.ts', 'packages/core/src/index.ts')).toBe('');
    expect(entryFor('@ultimat3/core')?.specifier).toBe('@ultimat3/core');
  });

  test('a single star gets one stem, leaving no wildcard in the specifier', () => {
    expect(substituteStem('./icons/*', 'arrow')).toBe('./icons/arrow');
    expect(stemOf('./src/icons/glyphs/*.ts', './src/icons/glyphs/arrow.ts')).toBe('arrow');
    expect(PACKAGE_ENTRIES.some((e) => e.specifier.includes('*'))).toBe(false);
  });

  test('every star receives the same stem, including stars past the first', () => {
    expect(substituteStem('./x/*/y/*', 'arrow')).toBe('./x/arrow/y/arrow');
    expect(substituteStem('./src/x/*.ts', 'arrow')).toBe('./src/x/arrow.ts');
    const stem = stemOf('./src/x/*/glyphs/*.ts', './src/x/arrow/glyphs/arrow.ts');
    expect(stem).toBe('arrow/glyphs/arrow');
    expect(substituteStem('./x/*/y/*', stem)).toBe('./x/arrow/glyphs/arrow/y/arrow/glyphs/arrow');
    expect(substituteStem('./x/*/y/*.ts', stem)).toBe(
      './x/arrow/glyphs/arrow/y/arrow/glyphs/arrow.ts',
    );
  });

  test('a multi-star target indexes the shared stem, never the path through later stars', async () => {
    // The reviewer's shape: `./icons/*` -> `./src/x/*/glyphs/*.ts`. The file below must be
    // `icons/arrow`, NOT `icons/arrow/glyphs/arrow`.
    const root = await fixtureRoot({ './icons/*': './src/x/*/glyphs/*.ts' });
    const found = await entriesOf('packages/probe/package.json', root);
    expect(found.map((e) => `${e.specifier}=${e.file}`)).toEqual([
      '@ultimat3/probe/icons/arrow=packages/probe/src/x/arrow/glyphs/arrow.ts',
    ]);
  });

  test('a multi-star target round-trips through every star, including an extensionless tail', async () => {
    // Both stars stand for the same stem: `icons/arrow.ts` maps to `src/arrow.ts/glyphs/arrow.ts`.
    const root = await fixtureRoot({ './icons/*': './src/*/glyphs/*' });
    const found = await entriesOf('packages/probe/package.json', root);
    expect(found.map((e) => `${e.specifier}=${e.file}`)).toEqual([
      '@ultimat3/probe/icons/arrow.ts=packages/probe/src/arrow.ts/glyphs/arrow.ts',
    ]);
  });

  test('a stem is inserted verbatim, never read as a replacement pattern', () => {
    expect(substituteStem('./icons/*', '$&')).toBe('./icons/$&');
    expect(substituteStem('./icons/*', '$`')).toBe('./icons/$`');
    expect(substituteStem('./icons/*', "$'")).toBe("./icons/$'");
    expect(substituteStem('./icons/*', '$$')).toBe('./icons/$$');
  });

  test('the static read IS the runtime namespace — values in, types out', () => {
    expect([...(entryFor('@ultimat3/core')?.values ?? [])].sort()).toEqual(
      Object.keys(coreIndex).sort(),
    );
    expect([...(entryFor('@ultimat3/core/page')?.values ?? [])].sort()).toEqual(
      Object.keys(corePage).sort(),
    );
    expect(isPackageValue('@ultimat3/core', 'UltimateError')).toBe(true);
    expect(isPackageValue('@ultimat3/core', 'Page')).toBe(false);
    expect(isPackageValue('./local', 'UltimateError')).toBe(false);
  });

  test('a repo path belongs to its package, the unscoped one included', () => {
    expect(packageOfPath('packages/core/src/errors.ts')).toBe('@ultimat3/core');
    expect(packageOfPath('packages/create-ultimate/src/index.ts')).toBe('create-ultimate');
    expect(packageOfPath('scripts/x.ts')).toBeUndefined();
  });
});

describe('the home a fix line names', () => {
  test('a browser-safe core value is imported from /page, the narrower entry', () => {
    const both = [...(entryFor('@ultimat3/core/page')?.values ?? [])].find((name) =>
      entryFor('@ultimat3/core')?.values.has(name),
    );
    expect(both).toBeDefined();
    expect(homeOf('@ultimat3/core', both ?? '')).toEqual({
      specifier: '@ultimat3/core/page',
      name: both ?? '',
    });
  });

  test('a value only the root carries stays at the root', () => {
    const rootOnly = [...(entryFor('@ultimat3/core')?.values ?? [])].find(
      (name) => !entryFor('@ultimat3/core/page')?.values.has(name),
    );
    expect(homeOf('@ultimat3/core', rootOnly ?? '').specifier).toBe('@ultimat3/core');
  });

  test("a re-exported value's home is the package that declares it, not the barrel", () => {
    expect(homeOf('@ultimat3/action', 't')).toEqual({ specifier: '@ultimat3/schema', name: 't' });
    // i18n's `t` is a different value of the same name: it is i18n's own.
    expect(homeOf('@ultimat3/i18n', 't').specifier).toBe('@ultimat3/i18n');
  });
});
