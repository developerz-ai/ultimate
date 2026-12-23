// The dockerignore-tests codemod: an image's ignore file with no word on tests gains the two globs
// `x new` writes; one that names a test file at all has decided, and is left as it is.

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

  test('a file naming a test, kept in or left out, has decided; no file is nothing', async () => {
    for (const own of ['**/*.test.ts\n', '!apps/web/smoke.test.ts\n', '**/*test*\n']) {
      const app = memoryCodemodApp({ [PATH]: own });
      expect([own, await codemod.run(app)]).toEqual([own, { changed: [], skipped: [] }]);
    }
    const commented = memoryCodemodApp({ [PATH]: '# never **/*.test.ts here yet\n' });
    expect((await codemod.run(commented)).changed).toEqual([PATH]);
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });
});
