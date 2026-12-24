// The dockerignore-tests codemod: an image's ignore file gains whichever of the two globs `x new`
// writes it lacks, where the app's own lines keep their say, and what stays in the image is said.

import { describe, expect, test } from 'bun:test';
import { names } from '../templates/naming';
import { containerFiles } from '../templates/scaffold-container';
import { memoryCodemodApp } from './codemod';
import { codemod, IGNORED_TESTS } from './dockerignore-tests';

const PATH = 'docker/Dockerfile.dockerignore';

describe('unit · codemod dockerignore-tests', () => {
  test('appends what x new writes, once, a missing last newline or not', async () => {
    const today = String(
      containerFiles(names('shop')).find((file) => file.path === PATH)?.contents,
    );
    expect(today).toContain(IGNORED_TESTS);
    // `**/test-results` is the browser's output, never a test.
    for (const held of ['node_modules\n**/test-results\n', 'node_modules\n**/test-results']) {
      const app = memoryCodemodApp({ [PATH]: held });
      expect(await codemod.run(app)).toEqual({ changed: [PATH], skipped: [] });
      expect(app.files[PATH]).toBe(`node_modules\n**/test-results\n${IGNORED_TESTS}`);
      expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    }
  });

  /** `held` after the codemod, which left a second run nothing to write. */
  const carried = async (held: string, tests: readonly string[] = []) => {
    const app = memoryCodemodApp({
      [PATH]: held,
      ...Object.fromEntries(tests.map((path) => [path, ''])),
    });
    const { changed, skipped } = await codemod.run(app);
    const text = app.files[PATH] ?? '';
    expect(await codemod.run(app)).toEqual({ changed: [], skipped });
    expect([changed, text !== held]).toEqual([text === held ? [] : [PATH], changed.length > 0]);
    return { text, reasons: skipped.map((one) => one.reason) };
  };
  const NOTE = IGNORED_TESTS.split('\n')[0];

  test('a line about some tests is no answer for the rest: only what is missing is added', async () => {
    // The shape that kept 152 test files in one app's image, in silence.
    expect(await carried('node_modules\napps/web/e2e/*.test.ts\n')).toEqual({
      text: `node_modules\napps/web/e2e/*.test.ts\n${IGNORED_TESTS}`,
      reasons: [],
    });
    expect((await carried('**/*.test.ts\ndocs\n')).text).toBe(
      `**/*.test.ts\ndocs\n${NOTE}\n**/*.test.tsx\n`,
    );
  });

  test('tests already left out some other way are not listed twice; no file is nothing', async () => {
    for (const own of ['**/*.test.*\n', '**/*test*\n', '*.test.ts*\n**/*.test.ts*\n']) {
      expect(await carried(own, ['apps/web/a.test.ts'])).toEqual({ text: own, reasons: [] });
    }
    expect((await carried('# never **/*.test.ts here yet\n')).text).toContain(IGNORED_TESTS);
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });

  // Docker reads no braces: the line names one file, so all 152 tests of one app stayed in its image.
  test('a glob in braces covers nothing, and the two that do are added under it', async () => {
    const held = 'node_modules\n**/*.test.{ts,tsx}\n';
    expect(await carried(held, ['apps/web/a.test.ts', 'packages/db/b.test.tsx'])).toEqual({
      text: `${held}${IGNORED_TESTS}`,
      reasons: [],
    });
  });

  test('a folder let back in after them keeps no test: nothing is left to say', async () => {
    const held = '**/*.test.ts\n**/*.test.tsx\n!apps\n';
    expect(await carried(held, ['apps/web/a.test.ts'])).toEqual({ text: held, reasons: [] });
  });

  // The last matching line decides, so a line added after the app's own `!` would undo it.
  test('a test the app keeps in the image stays there, and is said', async () => {
    const { text, reasons } = await carried('.git\n!apps/web/smoke.test.ts\ndocs\n', [
      'apps/web/smoke.test.ts',
      'apps/web/other.test.ts',
    ]);
    expect(text).toBe(`.git\n${IGNORED_TESTS}!apps/web/smoke.test.ts\ndocs\n`);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('1 test file stays in the image');
    expect(reasons[0]).toContain('!apps/web/smoke.test.ts');
  });

  test('a list of what to let in gains the lines after it, where they count', async () => {
    const tests = ['apps/web/a.test.ts', 'packages/db/b.test.tsx'];
    const held = '*\n!apps\n!packages/**\n';
    expect(await carried(held, tests)).toEqual({ text: `${held}${IGNORED_TESTS}`, reasons: [] });
  });

  test('a later line that lets the tests back in is the app`s: left, and said', async () => {
    const held = '**/*.test.ts\n**/*.test.tsx\n!apps/**\n';
    const { text, reasons } = await carried(held, ['apps/web/a.test.ts', 'apps/web/b.test.tsx']);
    expect(text).toBe(held);
    expect(reasons[0]).toContain('2 test files stay in the image');
    expect(reasons[0]).toContain('!apps/**');
  });
});
