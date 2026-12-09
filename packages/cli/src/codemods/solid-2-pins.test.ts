// The solid-2-pins codemod over an app on Solid 1: each `solid-js` 1.x pin moves to the 2.x `x new`
// writes in its own shape with `@solidjs/web` beside it, a tsconfig's `jsxImportSource` follows,
// and a range the app wrote itself is reported whole.

import { describe, expect, test } from 'bun:test';
import { SOLID_VERSION } from '../templates/scaffold-repo';
import { memoryCodemodApp } from './codemod';
import { codemod } from './solid-2-pins';

const manifest = (field: string, ...entries: readonly string[]): string =>
  `{\n  "name": "older",\n  "${field}": {\n    "@ultimat3/ui": "31.63.2",\n${entries.map((entry) => `    ${entry}`).join(',\n')}\n  }\n}\n`;

const tsconfig = (source: string): string =>
  `{\n  "compilerOptions": {\n    "jsx": "preserve",\n    "jsxImportSource": "${source}"\n  }\n}\n`;

describe('codemod · solid-2-pins', () => {
  test('is a codemod the engine can order', () => {
    expect(codemod.id).toBe('solid-2-pins');
    expect(codemod.since).toBe('32.0.0');
    expect(codemod.summary).toContain(SOLID_VERSION);
  });

  test('moves every 1.x pin in its own shape, adds @solidjs/web, and retargets the JSX', async () => {
    const app = memoryCodemodApp({
      'package.json': manifest('devDependencies', '"solid-js": "1.9.20"'),
      'apps/web/package.json': manifest('dependencies', '"solid-js": "^1.9.4"'),
      'packages/ui/package.json': manifest('peerDependencies', '"solid-js": "~1.9.10"'),
      'tsconfig.json': tsconfig('solid-js'),
    });
    const result = await codemod.run(app);
    expect(result.skipped).toEqual([]);
    expect([...result.changed].sort()).toEqual([
      'apps/web/package.json',
      'package.json',
      'packages/ui/package.json',
      'tsconfig.json',
    ]);
    const both = (range: string): readonly string[] => [
      `"@solidjs/web": "${range}"`,
      `"solid-js": "${range}"`,
    ];
    expect(app.files['package.json']).toBe(manifest('devDependencies', ...both(SOLID_VERSION)));
    expect(app.files['apps/web/package.json']).toBe(
      manifest('dependencies', ...both(`^${SOLID_VERSION}`)),
    );
    expect(app.files['packages/ui/package.json']).toBe(
      manifest('peerDependencies', ...both(`~${SOLID_VERSION}`)),
    );
    expect(app.files['tsconfig.json']).toBe(tsconfig('@solidjs/web'));
    // Twice is once.
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a manifest that already names @solidjs/web gets no second key', async () => {
    const app = memoryCodemodApp({
      'package.json': manifest('dependencies', '"@solidjs/web": "2.0.5"', '"solid-js": "1.9.20"'),
    });
    await codemod.run(app);
    expect(app.files['package.json']).toBe(
      manifest('dependencies', '"@solidjs/web": "2.0.5"', `"solid-js": "${SOLID_VERSION}"`),
    );
  });

  test('handles compact JSON and adds the renderer to the same dependency block', async () => {
    const source =
      '{"peerDependencies":{"solid-js":"~1.9.20"},"devDependencies":{"@solidjs/web":"2.0.5"}}';
    const app = memoryCodemodApp({ 'package.json': source });
    expect(await codemod.run(app)).toEqual({ changed: ['package.json'], skipped: [] });
    expect(app.files['package.json']).toBe(
      `{"peerDependencies":{"@solidjs/web":"~${SOLID_VERSION}","solid-js":"~${SOLID_VERSION}"},"devDependencies":{"@solidjs/web":"2.0.5"}}`,
    );
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a pin already on 2 is the app’s and untouched', async () => {
    const files = {
      'package.json': manifest('dependencies', '"@solidjs/web": "2.0.5"', '"solid-js": "2.0.5"'),
      'tsconfig.json': tsconfig('@solidjs/web'),
    };
    const app = memoryCodemodApp({ ...files });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files).toEqual(files);
  });

  test('a range the app wrote itself is reported with the version, never rewritten', async () => {
    const before = manifest('dependencies', '"solid-js": ">=1.9.0 <2.0.0"');
    const app = memoryCodemodApp({ 'package.json': before });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.path).toBe('package.json');
    expect(result.skipped[0]?.reason).toContain('>=1.9.0 <2.0.0');
    expect(result.skipped[0]?.reason).toContain(SOLID_VERSION);
    expect(app.files['package.json']).toBe(before);
  });
});
