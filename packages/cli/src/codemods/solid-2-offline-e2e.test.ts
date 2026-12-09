// The solid-2-offline-e2e codemod: the offline shape's write suite as `x new` wrote it, the click
// moved to its own turn; an edited suite reported; any other app untouched.

import { describe, expect, test } from 'bun:test';
import { offlineE2eFiles, WRITE_E2E } from '../templates/shapes/offline-e2e';
import { memoryCodemodApp } from './codemod';
import { codemod } from './solid-2-offline-e2e';

const today = (): string => {
  const file = offlineE2eFiles({ kebab: 'app' } as never).find((one) => one.path === WRITE_E2E);
  if (file === undefined || typeof file.contents !== 'string') {
    expect.unreachable('the offline shape writes its write e2e, as text');
  }
  return file.contents;
};

/** Today's suite with the click put back in the typing's turn: what 31.x wrote. */
const before = (): string =>
  today().replace(
    /\n {8}return true;\n {6}\}\);\n {6}\/\/ The click in a turn[^\n]*\n[^\n]*\n {6}await page\.evaluate\(\(\) => \{\n/,
    '\n',
  );

describe('codemod · solid-2-offline-e2e', () => {
  test('is a codemod of the major', () => {
    expect(codemod.id).toBe('solid-2-offline-e2e');
    expect(codemod.since).toBe('32.0.0');
  });

  test("31.x's suite becomes today's, once", async () => {
    expect(before()).not.toBe(today());
    const app = memoryCodemodApp({ [WRITE_E2E]: before() });
    expect(await codemod.run(app)).toEqual({ changed: [WRITE_E2E], skipped: [] });
    expect(app.files[WRITE_E2E]).toBe(today());
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('an edited suite is reported; an app with no such suite is untouched', async () => {
    const edited = `${before().replace("price.value = '3.50';", "price.value = '4.00';")}`;
    const app = memoryCodemodApp({ [WRITE_E2E]: edited });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skip) => skip.path)).toEqual([WRITE_E2E]);
    expect(app.files[WRITE_E2E]).toBe(edited);
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });
});
