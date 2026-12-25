// The advisory-overrides codemod: an app's root package.json gains the `overrides` a fresh one is
// written with, in the file's own layout; a floor the app already decides, anywhere, is its own.

import { describe, expect, test } from 'bun:test';
import { ADVISORY_OVERRIDES } from '../doctor-advisory-floors';
import { names } from '../templates/naming';
import { repoFiles } from '../templates/scaffold-repo';
import { codemod } from './advisory-overrides';
import { memoryCodemodApp } from './codemod';

const UNDER = '@solidjs/babel-plugin';
const FLOOR = '^8.1.1';
/** Laid out by hand: an array on one line and a trailing key the edit must not reflow. */
const manifest = (tail = '') =>
  `{\n  "name": "shop",\n  "workspaces": ["apps/*", "packages/*"],\n  "devDependencies": { "@ultimat3/cli": "33.1.3" }${tail}\n}\n`;
const run = async (source: string) => {
  const app = memoryCodemodApp({ 'package.json': source });
  return { result: await codemod.run(app), text: app.files['package.json'] ?? '', app };
};

describe('unit · codemod advisory-overrides', () => {
  test('adds what x new writes, every other byte kept, and once', async () => {
    const { result, text, app } = await run(manifest());
    expect(result).toEqual({ changed: ['package.json'], skipped: [] });
    expect(text).toBe(
      manifest(`,\n  "overrides": {\n    "${UNDER}": {\n      "parse5": "${FLOOR}"\n    }\n  }`),
    );
    const fresh = repoFiles(names('shop'), '33.2.0', true).find((f) => f.path === 'package.json');
    expect(JSON.parse(text).overrides).toEqual(JSON.parse(String(fresh?.contents)).overrides);
    expect(JSON.parse(text).overrides).toEqual(ADVISORY_OVERRIDES);
    expect((await codemod.run(app)).changed).toEqual([]);
  });

  test("joins the app's own overrides, and the ones it holds under the same package", async () => {
    const { text } = await run(
      manifest(
        `,\n  "overrides": { "left-pad": "1.3.0", "${UNDER}": { "html-entities": "2.6.0" } }`,
      ),
    );
    expect(JSON.parse(text).overrides).toEqual({
      'left-pad': '1.3.0',
      [UNDER]: { 'html-entities': '2.6.0', parse5: FLOOR },
    });
    expect(text).toContain('"workspaces": ["apps/*", "packages/*"],\n');
  });

  test('a floor the app decides itself is left alone, wherever it says it', async () => {
    for (const own of [
      '"overrides": { "parse5": "8.1.1" }',
      '"resolutions": { "parse5": "8.1.1" }',
      `"overrides": { "${UNDER}": { "parse5": "9.0.0" } }`,
    ]) {
      const source = manifest(`,\n  ${own}`);
      const { result, text } = await run(source);
      expect([own, result]).toEqual([own, { changed: [], skipped: [] }]);
      expect(text).toBe(source);
    }
  });

  test('a pin of its own below the floor is kept, and listed with both versions', async () => {
    for (const [own, said] of [
      ['"overrides": { "parse5": "7.2.0" }', 'parse5 7.2.0'],
      ['"resolutions": { "parse5": "npm:mine@1" }', 'parse5 npm:mine@1'],
      [`"overrides": { "${UNDER}": "2.0.5" }`, `${UNDER} 2.0.5`],
    ] as const) {
      const source = manifest(`,\n  ${own}`);
      const { result, text } = await run(source);
      expect(text).toBe(source);
      expect(result.changed).toEqual([]);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]?.reason).toContain(said);
      expect(result.skipped[0]?.reason).toContain(FLOOR);
    }
  });

  test('no @ultimat3/cli is no compiler to floor; no manifest, or a broken one, is nothing', async () => {
    for (const source of ['{ "name": "x" }\n', '{ "devDependencies": {\n', '[]\n']) {
      const { result, text } = await run(source);
      expect([source, result]).toEqual([source, { changed: [], skipped: [] }]);
      expect(text).toBe(source);
    }
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });
});
