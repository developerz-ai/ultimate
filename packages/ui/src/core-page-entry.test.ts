// An island built on this package carries none of core's error titles (5 kB: 68 rows it cannot
// raise). One import of the `@ultimat3/core` barrel anywhere in its graph brings the table back, so
// what a component reads of core comes from `@ultimat3/core/page`.

import { afterAll, expect, test } from 'bun:test';
// why: Bun ships no recursive remove; the entry lives in the package so `@ultimat3/*` resolves.
import { rm } from 'node:fs/promises';
// why: Bun exposes no path API.
import { join } from 'node:path';

const SRC = Bun.fileURLToPath(new URL('.', import.meta.url));
const TMP = join(SRC, '..', '.tmp', `core-page-entry-${String(process.pid)}`);
afterAll(() => rm(TMP, { recursive: true, force: true }));

/** Reads the table itself: the error screen titles and links X_INTERNAL and what the page raised. */
const READS_TITLES = ['components/ErrorState.tsx'];
/** A generator run by hand, in no chunk. */
const NOT_SHIPPED_TO_A_PAGE = /^icons\/build-icons\.ts$|\.test\.tsx?$|-fixture\.tsx?$/;

test('no module but the error screen imports a value from the core barrel', async () => {
  const files = (await Array.fromAsync(new Bun.Glob('**/*.{ts,tsx}').scan(SRC))).filter(
    (path) => !NOT_SHIPPED_TO_A_PAGE.test(path),
  );
  const importers: string[] = [];
  for (const path of files) {
    const loader = path.endsWith('.tsx') ? 'tsx' : 'ts';
    const { imports } = new Bun.Transpiler({ loader }).scan(await Bun.file(join(SRC, path)).text());
    if (imports.some((one) => one.path === '@ultimat3/core')) importers.push(path);
  }
  expect(files.length).toBeGreaterThan(100);
  expect(importers).toEqual(READS_TITLES);
});

// The half a scan of this package cannot see: money, time and i18n are in the same chunk.
test('a chunk that formats money, dates and strings holds no titles table', async () => {
  const entry = join(TMP, 'formats.ts');
  const held = [
    ['moneyText', 'components/money-view'],
    ['dateTimeView', 'components/date-time-view'],
    ['useUi', 'theme/context'],
  ];
  await Bun.write(
    entry,
    `${held.map(([name, path]) => `import { ${name} } from '${join(SRC, path ?? '')}';\n`).join('')}` +
      "import { subsetTranslator } from '@ultimat3/i18n/subset';\n" +
      `globalThis.held = [subsetTranslator, ${held.map(([name]) => name).join(', ')}];\n`,
  );
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm' });
  // `minify: false` writes one `// <path>` banner per module kept.
  const kept =
    (await built.outputs[0]?.text())?.split('\n').filter((line) => /^\/\/ \S+\.ts$/.test(line)) ??
    [];
  const from = (name: string) => kept.filter((line) => line.includes(`packages/${name}/src/`));
  expect([from('money').length, from('time').length, from('i18n').length]).not.toContain(0);
  expect(
    kept.filter((line) => line.includes('error-codes.ts') && !line.endsWith('/error-codes.ts')),
  ).toEqual([]);
}, 30_000);
