// A stylesheet or an island that does not compile, as `x` reports it: the file, the line and the
// column in `at`, and the line itself with a caret. Both said which file and not where in it.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no recursive remove.
import { rm } from 'node:fs/promises';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { childLoad } from './app-load-child-fixture';
import { failedPageRoutes } from './dev-overlay';
import { buildIslands } from './island-bundle';
import { clearIslandChunkCache } from './island-identity';
import type { Finding } from './output';
import { findingFrom } from './output';
import { processRoot } from './process-root-fixture';

// Inside the package: an island and a sheet resolve the framework's own packages from here.
const ROOT = processRoot(join(import.meta.dir, '..', '.compile-place-fixture'));
const write = (path: string, text: string): Promise<number> => Bun.write(join(ROOT, path), text);
const fresh = async (): Promise<void> => {
  await rm(join(ROOT, 'apps'), { recursive: true, force: true });
  clearIslandChunkCache();
};

beforeAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
  await write('package.json', JSON.stringify({ name: 'compile-place-fixture' }));
  await write('app.config.ts', "export const config = { name: 'fixture' };\n");
});
afterAll(() => rm(ROOT, { recursive: true, force: true }));

describe('a page whose stylesheet does not compile', () => {
  const PAGE = 'apps/web/site/pricing/page.tsx';
  const SHEET = 'apps/web/site/pricing/page.module.scss';

  test('is reported at the line of the sheet, and its URL answers it', async () => {
    await fresh();
    await write(SHEET, '.a {\n  color: $nope;\n}\n');
    await write(
      PAGE,
      "import s from './page.module.scss';\nexport const Page = () => <b class={s.a} />;\n",
    );
    const findings = await childLoad(ROOT);
    expect(findings.map(({ code, at, frame, meta }) => ({ code, at, frame, meta }))).toEqual([
      {
        code: 'X_PRERENDER_FAILED',
        at: `${SHEET}:2:10`,
        frame: ['> 2 |   color: $nope;', '    |          ^'],
        meta: { module: PAGE },
      },
    ]);
    expect(failedPageRoutes(findings).map((route) => route.path)).toEqual(['/pricing']);
  });
});

describe('an island that does not bundle', () => {
  const ISLAND = 'apps/web/shared/a.island.tsx';
  const failure = async (): Promise<Finding> => {
    try {
      await buildIslands(ROOT, { only: ISLAND });
    } catch (error) {
      return findingFrom(error, ROOT);
    }
    return expect.unreachable('the island built');
  };

  test('a syntax error in a file it imports: that file, at its line', async () => {
    await fresh();
    await write('apps/web/shared/price.ts', 'export const a = 1;\nexport const price = ;\n');
    await write(
      ISLAND,
      "import { price } from './price';\nexport function mount(el: HTMLElement): void {\n  el.textContent = String(price);\n}\n",
    );
    const found = await failure();
    expect([found.code, found.at]).toEqual(['X_BUILD_FAILED', 'apps/web/shared/price.ts:2:22']);
    expect(found.frame).toEqual(['> 2 | export const price = ;', '    |                      ^']);
    expect(found.cause).toContain(ISLAND);
  });

  test('a syntax error in the island itself', async () => {
    await fresh();
    await write(ISLAND, 'export function mount(el: HTMLElement): void {\n  const x = ;\n}\n');
    expect((await failure()).at).toBe(`${ISLAND}:2:13`);
  });

  test('a stylesheet it imports: the sheet, at its line', async () => {
    await fresh();
    await write('apps/web/shared/a.module.scss', '.a {\n  color: $nope;\n}\n');
    await write(
      ISLAND,
      "import s from './a.module.scss';\nexport function mount(el: HTMLElement): void {\n  el.className = s.a ?? '';\n}\n",
    );
    expect((await failure()).at).toBe('apps/web/shared/a.module.scss:2:10');
  });
});

test('a place that fights being read costs the place, never the finding', () => {
  const coded = { code: 'X_BUILD_FAILED', cause: 'c', fix: 'x build' };
  // Every read of a revoked proxy throws.
  const { proxy: trap, revoke } = Proxy.revocable({}, {});
  revoke();
  for (const meta of [trap, { place: trap }, { place: { file: 'a.ts', line: 1, column: 1 } }, 3]) {
    expect(findingFrom({ ...coded, meta })).toEqual(coded);
  }
});

test("a plugin's error, which Bun places at line 0, prints no place rather than a false one", () => {
  const position = { file: '/app/a.module.scss', line: 0, column: 0, lineText: '' };
  const coded = { code: 'X_BUILD_FAILED', cause: 'c', fix: 'x build' };
  expect(findingFrom({ ...coded, errors: [{ name: 'BuildMessage', position }] })).toEqual(coded);
});
