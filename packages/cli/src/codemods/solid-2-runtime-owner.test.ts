// The solid-2-runtime-owner codemod over an app's islands: `getOwner`, `runWithOwner`, `untrack` join every
// shorthand `setSolidRuntime({ … })` and the `solid-js` import beside it, in the layout each was
// written in; a registration it cannot read is reported, never guessed at.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod } from './solid-2-runtime-owner';

const lines = (...text: readonly string[]): string => `${text.join('\n')}\n`;

/** The scaffold's theme toggle as 31.63.2's `x new` wrote it: imports and registration. */
const OLD_TOGGLE = lines(
  "import { setSolidRuntime, ThemeToggle, UiProvider } from '@ultimat3/ui';",
  'import {',
  '  createContext,',
  '  createEffect,',
  '  createMemo,',
  '  createRoot,',
  '  createSignal,',
  '  onCleanup,',
  '  useContext,',
  "} from 'solid-js';",
  '',
  'export function mount(el: HTMLElement): void {',
  '  setSolidRuntime({',
  '    createContext,',
  '    useContext,',
  '    createSignal,',
  '    createMemo,',
  '    createEffect,',
  '    onCleanup,',
  '    createRoot,',
  '  });',
  '}',
);

/** The same lines as 32.0.0's `x new` writes them. */
const NEW_TOGGLE = lines(
  "import { setSolidRuntime, ThemeToggle, UiProvider } from '@ultimat3/ui';",
  'import {',
  '  createContext,',
  '  createEffect,',
  '  createMemo,',
  '  createRoot,',
  '  createSignal,',
  '  getOwner,',
  '  onCleanup,',
  '  runWithOwner,',
  '  untrack,',
  '  useContext,',
  "} from 'solid-js';",
  '',
  'export function mount(el: HTMLElement): void {',
  '  setSolidRuntime({',
  '    createContext,',
  '    useContext,',
  '    createSignal,',
  '    createMemo,',
  '    createEffect,',
  '    onCleanup,',
  '    createRoot,',
  '    getOwner,',
  '    runWithOwner,',
  '    untrack,',
  '  });',
  '}',
);

describe('codemod · solid-2-runtime-owner', () => {
  test('is a codemod the engine can order', () => {
    expect(codemod.id).toBe('solid-2-runtime-owner');
    expect(codemod.since).toBe('32.0.0');
  });

  test('the scaffold toggle 31.63.2 wrote becomes the one 32.0.0 writes, once', async () => {
    const app = memoryCodemodApp({ 'apps/web/shared/theme-toggle.island.tsx': OLD_TOGGLE });
    expect(await codemod.run(app)).toEqual({
      changed: ['apps/web/shared/theme-toggle.island.tsx'],
      skipped: [],
    });
    expect(app.files['apps/web/shared/theme-toggle.island.tsx']).toBe(NEW_TOGGLE);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a one-line registration stays one line while it fits, and an unsorted import is appended to', async () => {
    const app = memoryCodemodApp({
      'apps/web/site/chart.island.tsx': lines(
        "import { useContext, createContext, createSignal } from 'solid-js';",
        '  setSolidRuntime({ createContext, useContext, createSignal });',
      ),
    });
    await codemod.run(app);
    expect(app.files['apps/web/site/chart.island.tsx']).toBe(
      lines(
        "import { useContext, createContext, createSignal, getOwner, runWithOwner, untrack } from 'solid-js';",
        '  setSolidRuntime({ createContext, useContext, createSignal, getOwner, runWithOwner, untrack });',
      ),
    );
  });

  test('a registration past 100 columns breaks onto one name a line', async () => {
    const app = memoryCodemodApp({
      'apps/web/site/wide.island.tsx': lines(
        "import { createContext, createEffect, createMemo, createRoot, createSignal, onCleanup, useContext } from 'solid-js';",
        '  setSolidRuntime({ createContext, useContext, createSignal, createMemo, createEffect, onCleanup, createRoot });',
      ),
    });
    await codemod.run(app);
    const out = app.files['apps/web/site/wide.island.tsx'] ?? '';
    expect(out).toContain('  setSolidRuntime({\n    createContext,\n');
    expect(out).toContain(
      '    createRoot,\n    getOwner,\n    runWithOwner,\n    untrack,\n  });\n',
    );
    expect(out).toContain('  onCleanup,\n  runWithOwner,\n  untrack,\n  useContext,\n} from');
  });

  test('a renamed function or a missing solid-js import is reported and left whole', async () => {
    const renamed = lines(
      "import { createSignal } from 'solid-js';",
      'setSolidRuntime({ createSignal, createEffect: myEffect });',
    );
    const unimported = lines(
      "import * as Solid from 'solid-js';",
      'setSolidRuntime({ ...Solid });',
    );
    const app = memoryCodemodApp({
      'apps/web/site/a.island.tsx': renamed,
      'apps/web/site/b.island.tsx': lines('setSolidRuntime({ createSignal });'),
      'apps/web/site/c.island.tsx': unimported,
    });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skip) => skip.path)).toEqual([
      'apps/web/site/a.island.tsx',
      'apps/web/site/b.island.tsx',
      'apps/web/site/c.island.tsx',
    ]);
    for (const skip of result.skipped)
      expect(skip.reason).toContain('getOwner, runWithOwner and untrack');
    expect(app.files['apps/web/site/a.island.tsx']).toBe(renamed);
    expect(app.files['apps/web/site/c.island.tsx']).toBe(unimported);
  });

  test('upgrades every statement including semicolon-free registrations and imports', async () => {
    const path = 'apps/web/site/multiple.island.tsx';
    const app = memoryCodemodApp({
      [path]: lines(
        "import { createSignal, getOwner, runWithOwner } from 'solid-js'",
        "import { untrack } from 'solid-js';",
        'setSolidRuntime({ createSignal, getOwner, runWithOwner, untrack });',
        'setSolidRuntime({ createSignal, getOwner, runWithOwner })',
        'setSolidRuntime({ createSignal });',
      ),
    });
    expect(await codemod.run(app)).toEqual({ changed: [path], skipped: [] });
    expect(app.files[path]).toBe(
      lines(
        "import { createSignal, getOwner, runWithOwner } from 'solid-js'",
        "import { untrack } from 'solid-js';",
        'setSolidRuntime({ createSignal, getOwner, runWithOwner, untrack });',
        'setSolidRuntime({ createSignal, getOwner, runWithOwner, untrack })',
        'setSolidRuntime({ createSignal, getOwner, runWithOwner, untrack });',
      ),
    );
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test.each(['const untrack = () => 1;', 'const { untrack } = anotherRuntime;'])(
    'leaves a Solid helper binding untouched: %s',
    async (binding) => {
      const path = 'apps/web/site/local.island.tsx';
      const source = lines(
        "import { createSignal } from 'solid-js';",
        binding,
        'setSolidRuntime({ createSignal });',
      );
      const app = memoryCodemodApp({ [path]: source });
      const result = await codemod.run(app);
      expect(result.changed).toEqual([]);
      expect(result.skipped[0]?.reason).toContain('untrack is already bound');
      expect(app.files[path]).toBe(source);
    },
  );

  test('reports an unsupported second registration without editing the file', async () => {
    const path = 'apps/web/site/multiple.island.tsx';
    const source = lines(
      "import { createSignal } from 'solid-js';",
      'setSolidRuntime({ createSignal });',
      'setSolidRuntime(runtime);',
    );
    const app = memoryCodemodApp({ [path]: source });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((entry) => entry.path)).toEqual([path]);
    expect(app.files[path]).toBe(source);
  });

  test('a file with no registration, or one that has all ten, is untouched', async () => {
    const app = memoryCodemodApp({
      'apps/web/site/page.tsx': "import { For } from 'solid-js';\n",
      'apps/web/site/done.island.tsx': lines(
        "import { getOwner, runWithOwner, untrack } from 'solid-js';",
        'setSolidRuntime({ getOwner, runWithOwner, untrack });',
      ),
    });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });
});
