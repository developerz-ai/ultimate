// The runtime-pin codemod over the two pin sites a 33.0.0 hop moved by hand (#1814): `.tool-versions`'
// `bun` line, raised to the floor, and the `@types/bun` dependency, carried to the exact version
// `x new` writes. A spelling only the app can move is left whole and reported with its diff.

import { describe, expect, test } from 'bun:test';
import { REQUIRED_BUN } from '../app-root';
import { BUN_TYPES_VERSION } from '../templates/scaffold-repo';
import { memoryCodemodApp } from './codemod';
import { codemod } from './runtime-pin';

const manifest = (types: string, field = 'devDependencies'): string =>
  `{\n  "name": "older",\n  "engines": {\n    "bun": ">=${REQUIRED_BUN}"\n  },\n  "${field}": {\n    "@types/bun": "${types}",\n    "typescript": "^7.0.2"\n  }\n}\n`;

describe('codemod · runtime-pin, .tool-versions', () => {
  test('the bun line moves to the floor; every other tool stays', async () => {
    const app = memoryCodemodApp({ '.tool-versions': 'nodejs 22.1.0\nbun 1.4.4\n' });
    const result = await codemod.run(app);
    expect(result).toEqual({ changed: ['.tool-versions'], skipped: [] });
    expect(app.files['.tool-versions']).toBe(`nodejs 22.1.0\nbun ${REQUIRED_BUN}\n`);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a series spelling below the floor is the app’s, reported', async () => {
    const app = memoryCodemodApp({ '.tool-versions': 'bun 1.4\n' });
    const result = await codemod.run(app);
    expect(app.files['.tool-versions']).toBe('bun 1.4\n');
    expect(result.skipped.map((skip) => skip.path)).toEqual(['.tool-versions']);
  });
});

describe('codemod · runtime-pin, @types/bun', () => {
  test('an exact pin below the scaffold’s is carried to it', async () => {
    const app = memoryCodemodApp({ 'package.json': manifest('1.4.4') });
    expect(await codemod.run(app)).toEqual({ changed: ['package.json'], skipped: [] });
    expect(app.files['package.json']).toBe(manifest(BUN_TYPES_VERSION));
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a caret an older scaffold wrote lands on the exact pin, in dependencies too', async () => {
    const app = memoryCodemodApp({ 'package.json': manifest('^1.3.0', 'dependencies') });
    await codemod.run(app);
    expect(app.files['package.json']).toBe(manifest(BUN_TYPES_VERSION, 'dependencies'));
  });

  test('a pin at or above the scaffold’s is left alone', async () => {
    for (const types of [BUN_TYPES_VERSION, '9.9.9', `^${BUN_TYPES_VERSION}`]) {
      const app = memoryCodemodApp({ 'package.json': manifest(types) });
      expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    }
  });

  test('a floating spelling is the app’s: left whole, reported with the diff', async () => {
    const app = memoryCodemodApp({ 'package.json': manifest('latest') });
    const result = await codemod.run(app);
    expect(app.files['package.json']).toBe(manifest('latest'));
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain('package.json:7');
    expect(result.skipped[0]?.diff).toContain(`+    "@types/bun": "${BUN_TYPES_VERSION}",`);
  });
});
