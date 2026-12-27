// What sharing one read has to guarantee: sixteen guards over one tree is one walk per glob and
// one compile per stylesheet, and a guard handed a text it did not ask the disk for still gets the
// text that is on disk.

import { describe, expect, mock, test } from 'bun:test';
// why: Bun ships no temp-directory API; `mkdtemp`/`rm` own a throwaway app root's lifetime.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { asset, setAssetResolver } from '@ultimat3/render';
import { guardSources } from './guard-sources';
import { GUARD_DIR, guardFindings } from './guards';

const withApp = async (
  files: Readonly<Record<string, string>>,
  body: (root: string) => Promise<void>,
): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'x-guard-sources-'));
  try {
    for (const [path, contents] of Object.entries(files))
      await Bun.write(join(root, path), contents);
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const memoBlankAt = (root: string) => {
  const { memoBlank } = guardSources(root);
  if (memoBlank === undefined) return expect.unreachable('guardSources must provide memoBlank');
  return memoBlank;
};

describe('unit · guard sources · one read of the app per gate run', () => {
  test('files() answers app-root-relative paths, sorted, with their text', async () => {
    await withApp(
      { 'apps/web/b.module.scss': '.b{}', 'apps/web/a.module.scss': '.a{}', 'apps/web/a.tsx': 'x' },
      async (root) => {
        expect(await guardSources(root).files('apps/**/*.scss')).toEqual([
          { path: 'apps/web/a.module.scss', text: '.a{}' },
          { path: 'apps/web/b.module.scss', text: '.b{}' },
        ]);
      },
    );
  });

  test('a seeded path is the text the step already read — never a second read of the disk', async () => {
    await withApp(
      { 'apps/web/app/a.ts': 'on disk', 'apps/web/app/b.ts': 'also on disk' },
      async (root) => {
        const sources = guardSources(root, [{ path: 'apps/web/app/a.ts', source: 'already read' }]);
        expect(await sources.files('apps/**/*.ts')).toEqual([
          { path: 'apps/web/app/a.ts', text: 'already read' },
          { path: 'apps/web/app/b.ts', text: 'also on disk' },
        ]);
      },
    );
  });

  test('a dependency, a build output and a cache are never the app', async () => {
    await withApp(
      {
        'apps/web/node_modules/pkg/x.scss': '.x{}',
        'apps/web/.x/static/x.scss': '.x{}',
        'packages/ui/dist/x.scss': '.x{}',
        'apps/web/kept.scss': '.kept{}',
      },
      async (root) => {
        const found = await guardSources(root).files('{apps,packages}/**/*.scss');
        expect(found.map((file) => file.path)).toEqual(['apps/web/kept.scss']);
      },
    );
  });

  // The property the seam exists for. A second ask is the SAME list — not an equal one — so a
  // second guard asking for the stylesheets costs no walk and no read.
  test('the same glob asked twice is one walk, and two globs share each file they both match', async () => {
    await withApp({ 'apps/web/a.module.scss': '.a{}' }, async (root) => {
      const sources = guardSources(root);
      const first = await sources.files('apps/**/*.scss');
      expect(await sources.files('apps/**/*.scss')).toBe(first);
      await Bun.write(join(root, 'apps/web/a.module.scss'), '.changed{}');
      // A different glob over the same file: the text is the one already read this run.
      expect((await sources.files('apps/web/*.scss'))[0]?.text).toBe('.a{}');
    });
  });

  test('compiled() answers the CSS and the class map the build would, once', async () => {
    await withApp(
      { 'apps/web/card.module.scss': '.card { &-title { color: inherit; } }\n' },
      async (root) => {
        const sources = guardSources(root);
        const sheet = await sources.compiled('apps/web/card.module.scss');
        expect(Object.keys(sheet?.classes ?? {})).toEqual(['card-title']);
        expect(sheet?.css).toContain('color:inherit');
        expect(await sources.compiled('apps/web/card.module.scss')).toBe(sheet);
      },
    );
  });

  // Never a throw: `compiled()` answers `undefined` for a sheet it cannot read, and a guard that
  // reports the sheet asks `compileError()` for the compiler's own first line to say why.
  test('a stylesheet that does not compile, or does not exist, is undefined', async () => {
    await withApp({ 'apps/web/bad.module.scss': '.a { color: ; ' }, async (root) => {
      const sources = guardSources(root);
      expect(await sources.compiled('apps/web/bad.module.scss')).toBeUndefined();
      expect(await sources.compiled('apps/web/absent.module.scss')).toBeUndefined();
    });
  });

  test("compileError() is the compiler's first line, and undefined for a sheet that compiles", async () => {
    await withApp(
      { 'apps/web/bad.module.scss': '.a { color: ; ', 'apps/web/ok.module.scss': '.a{color:red}' },
      async (root) => {
        const sources = guardSources(root);
        const error = await sources.compileError?.('apps/web/bad.module.scss');
        expect(error).toBeString();
        expect(error).not.toContain('\n');
        expect(error?.toLowerCase()).toContain('expected');
        // The compiler's words, never the temp root or render's wrapper around them.
        expect(error).not.toContain(root);
        expect(error).not.toContain('did not compile');
        expect(await sources.compileError?.('apps/web/ok.module.scss')).toBeUndefined();
        const absent = await sources.compileError?.('apps/web/absent.module.scss');
        expect(absent).toContain('apps/web/absent.module.scss');
        expect(absent).not.toContain(root);
      },
    );
  });

  test('memoBlank reuses exact text for the same callback only within one run', async () => {
    await withApp({}, async (root) => {
      const memoBlank = memoBlankAt(root);
      const blankDigits = mock((text: string) => text.replace(/\d/g, ' '));
      const blankLetters = mock((text: string) => text.replace(/[a-z]/g, ' '));

      expect(memoBlank(blankDigits, 'a1')).toBe('a ');
      expect(memoBlank(blankDigits, 'a1')).toBe('a ');
      expect(blankDigits).toHaveBeenCalledTimes(1);
      expect(memoBlank(blankDigits, '1a')).toBe(' a');
      expect(blankDigits).toHaveBeenCalledTimes(2);
      expect(memoBlank(blankLetters, 'a1')).toBe(' 1');
      expect(blankLetters).toHaveBeenCalledTimes(1);

      expect(memoBlankAt(root)(blankDigits, 'a1')).toBe('a ');
      expect(blankDigits).toHaveBeenCalledTimes(3);
    });
  });

  test('memoBlank shares equivalent callbacks only under the same explicit key', async () => {
    await withApp({}, async (root) => {
      const memoBlank = memoBlankAt(root);
      const first = mock((text: string) => text.replace(/\d/g, ' '));
      const second = mock((text: string) => text.replace(/\d/g, ' '));
      const key = 'test:blank-digits:v1';

      expect(memoBlank(first, 'a1', key)).toBe('a ');
      expect(memoBlank(second, 'a1', key)).toBe('a ');
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(0);

      expect(memoBlank(second, 'a1', 'test:blank-digits:v2')).toBe('a ');
      expect(second).toHaveBeenCalledTimes(1);
      expect(memoBlank(second, 'a1')).toBe('a ');
      expect(second).toHaveBeenCalledTimes(2);
    });
  });

  test('memoBlank keeps 64 rule identities and computes uncached beyond that limit', async () => {
    await withApp({}, async (root) => {
      const memoBlank = memoBlankAt(root);
      const first = mock((text: string) => text.replace(/\d/g, ' '));
      expect(memoBlank(first, 'a1')).toBe('a ');
      for (let i = 0; i < 63; i++) {
        expect(memoBlank(first, 'a1', `test:blank-digits-${i}:v1`)).toBe('a ');
      }

      const overflow = mock((text: string) => text.replace(/[a-z]/g, ' '));
      expect(memoBlank(overflow, 'a1')).toBe(' 1');
      expect(memoBlank(overflow, 'a1')).toBe(' 1');
      expect(overflow).toHaveBeenCalledTimes(2);
      expect(memoBlank(first, 'a1')).toBe('a ');
      expect(memoBlank(first, 'a1', 'test:blank-digits-62:v1')).toBe('a ');
      expect(first).toHaveBeenCalledTimes(64);
    });
  });

  test('every guard in one run is handed the SAME sources', async () => {
    const guard = (name: string): string =>
      [
        'export const guard = {',
        `  summary: '${name}',`,
        '  async check(root, sources) {',
        "    const files = await sources.files('apps/**/*.scss');",
        '    globalThis.__seen = [...(globalThis.__seen ?? []), files];',
        '    return [];',
        '  },',
        '};',
        '',
      ].join('\n');
    await withApp(
      {
        [`${GUARD_DIR}/one.ts`]: guard('one'),
        [`${GUARD_DIR}/two.ts`]: guard('two'),
        'apps/web/a.module.scss': '.a{}',
      },
      async (root) => {
        const holder = globalThis as { __seen?: unknown[] };
        holder.__seen = [];
        expect(await guardFindings(root)).toEqual([]);
        expect(holder.__seen).toHaveLength(2);
        expect(holder.__seen[0]).toBe(holder.__seen[1]);
        holder.__seen = undefined as never;
      },
    );
  });
});

// A sheet's `asset()` resolves through the site asset table `loadApp` installs for the build. A
// guard compiles before any app is loaded, and with no table every sheet naming a font read as
// broken — or, before 31.4.1, made the custom-property guard pass the whole app on nothing.
describe('unit · guard sources · asset() in a sheet resolves as the build resolves it', () => {
  const FONT = '@font-face { font-family: x; src: url(asset("assets/fonts/a.woff2")); }\n';
  const SHEET = 'apps/web/shared/global.scss';

  test("a sheet naming an asset the app holds compiles, to the asset's hashed URL", async () => {
    await withApp(
      { [SHEET]: FONT, 'apps/web/site/assets/fonts/a.woff2': 'font bytes' },
      async (root) => {
        const sources = guardSources(root);
        expect(await sources.compileError?.(SHEET)).toBeUndefined();
        expect((await sources.compiled(SHEET))?.css).toMatch(
          /\/assets\/fonts\/a\.[0-9a-f]{8}\.woff2/,
        );
      },
    );
  });

  test('an asset() naming a file the app does not hold is still a compile error', async () => {
    await withApp({ [SHEET]: FONT }, async (root) => {
      const error = await guardSources(root).compileError?.(SHEET);
      expect(error).toContain('no file at apps/web/site/assets/fonts/a.woff2');
      expect(error).not.toContain(root);
    });
  });

  test('a table installed before the compile is the one installed after it', async () => {
    await withApp(
      { [SHEET]: FONT, 'apps/web/site/assets/fonts/a.woff2': 'font bytes' },
      async (root) => {
        setAssetResolver((path) => `/installed/${path}`);
        try {
          expect(await guardSources(root).compileError?.(SHEET)).toBeUndefined();
          expect(asset('assets/fonts/a.woff2')).toBe('/installed/assets/fonts/a.woff2');
        } finally {
          setAssetResolver(undefined);
        }
        // And none left behind where none was installed.
        await guardSources(root).compiled(SHEET);
        expect(() => asset('assets/fonts/a.woff2')).toThrow(/no site asset table installed/);
      },
    );
  });
});
