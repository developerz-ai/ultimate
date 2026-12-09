// The solid-2-imports codemod over an app's own sources: `solid-js/web` and the `JSX` type move to
// `@solidjs/web`, every other byte stays, and a `type JSX` inside a value import is reported.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod } from './solid-2-imports';

describe('codemod · solid-2-imports', () => {
  test('is a codemod the engine can order', () => {
    expect(codemod.id).toBe('solid-2-imports');
    expect(codemod.since).toBe('32.0.0');
  });

  test('moves solid-js/web and the JSX type, and leaves the values on solid-js', async () => {
    const app = memoryCodemodApp({
      'apps/web/site/counter.island.tsx': [
        "import type { JSX } from 'solid-js';",
        "import { createSignal } from 'solid-js';",
        "import { render } from 'solid-js/web';",
        'const lazy = () => import("solid-js/web");',
        '',
      ].join('\n'),
      'packages/ui/src/card.tsx': "import type { Component, JSX } from 'solid-js';\n",
      'apps/web/app/plain.ts': "export const unrelated = 'solid-js/web';\n",
    });
    const result = await codemod.run(app);
    expect(result).toEqual({
      changed: ['apps/web/site/counter.island.tsx', 'packages/ui/src/card.tsx'],
      skipped: [],
    });
    expect(app.files['apps/web/site/counter.island.tsx']).toBe(
      [
        "import type { JSX } from '@solidjs/web';",
        "import { render } from '@solidjs/web';",
        "import { createSignal } from 'solid-js';",
        'const lazy = () => import("@solidjs/web");',
        '',
      ].join('\n'),
    );
    expect(app.files['packages/ui/src/card.tsx']).toBe(
      "import type { JSX } from '@solidjs/web';\nimport type { Component } from 'solid-js';\n",
    );
    // A string that only spells the path is no import.
    expect(app.files['apps/web/app/plain.ts']).toBe("export const unrelated = 'solid-js/web';\n");
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  // The import lands where Biome's sorter wants it, or the app's lint refuses the file: between
  // the scoped packages, before `solid-js` and the relative paths — a multi-line import stays whole.
  test('each moved import takes its sorted place in the import block', async () => {
    const app = memoryCodemodApp({
      'apps/web/shared/toggle.island.tsx': [
        '// header',
        "import { useT } from '@app/i18n';",
        "import { mountOver } from '@ultimat3/render/client';",
        'import {',
        '  createSignal,',
        "} from 'solid-js';",
        "import type { JSX } from 'solid-js';",
        "import { render } from 'solid-js/web';",
        "import styles from './toggle.module.scss';",
        '',
        'export const x = 1;',
        '',
      ].join('\n'),
    });
    await codemod.run(app);
    expect(app.files['apps/web/shared/toggle.island.tsx']).toBe(
      [
        '// header',
        "import { useT } from '@app/i18n';",
        "import type { JSX } from '@solidjs/web';",
        "import { render } from '@solidjs/web';",
        "import { mountOver } from '@ultimat3/render/client';",
        'import {',
        '  createSignal,',
        "} from 'solid-js';",
        "import styles from './toggle.module.scss';",
        '',
        'export const x = 1;',
        '',
      ].join('\n'),
    );
  });

  test('lifts JSX aliases and only rewrites real module references', async () => {
    const path = 'apps/web/site/example.tsx';
    const data = `export const doc = "export { render } from 'solid-js/web'; import('solid-js/web')";`;
    const source = [
      "import type { JSX as SolidJSX, Accessor } from 'solid-js';",
      "import { render } from 'solid-js/web';",
      "export { hydrate } from 'solid-js/web';",
      "export const lazy = () => import('solid-js/web');",
      data,
    ].join('\n');
    const app = memoryCodemodApp({ [path]: source });
    expect(await codemod.run(app)).toEqual({ changed: [path], skipped: [] });
    expect(app.files[path]).toContain("import type { JSX as SolidJSX } from '@solidjs/web';");
    expect(app.files[path]).toContain("import type { Accessor } from 'solid-js';");
    expect(app.files[path]).toContain("import { render } from '@solidjs/web';");
    expect(app.files[path]).toContain("export { hydrate } from '@solidjs/web';");
    expect(app.files[path]).toContain("() => import('@solidjs/web')");
    expect(app.files[path]).toContain(data);
  });

  test('moves JSX from a barrel without changing the exported alias', async () => {
    const path = 'packages/ui/src/index.ts';
    const app = memoryCodemodApp({
      [path]: "export type { Component, JSX as ViewJSX } from 'solid-js';\n",
    });
    expect(await codemod.run(app)).toEqual({ changed: [path], skipped: [] });
    expect(app.files[path]).toBe(
      "export type { Component } from 'solid-js';\nexport type { JSX as ViewJSX } from '@solidjs/web';\n",
    );
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('reports an inline JSX type in a value re-export', async () => {
    const path = 'packages/ui/src/index.ts';
    const text = "export { createSignal, type JSX as ViewJSX } from 'solid-js';\n";
    const app = memoryCodemodApp({ [path]: text });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain('@solidjs/web type import or export');
    expect(app.files[path]).toBe(text);
  });

  test('a type JSX beside values is reported, not split', async () => {
    const before = "import { For, type JSX } from 'solid-js';\n";
    const app = memoryCodemodApp({ 'apps/web/app/list.tsx': before });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skip) => skip.path)).toEqual(['apps/web/app/list.tsx']);
    expect(result.skipped[0]?.reason).toContain('@solidjs/web');
    expect(app.files['apps/web/app/list.tsx']).toBe(before);
  });
});
