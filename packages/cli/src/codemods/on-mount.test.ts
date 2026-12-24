// The on-mount codemod: Solid 2 has no `onMount`. A file whose every `onMount` call runs a block
// that answers nothing and calls no Solid primitive is renamed to `onSettled` — import and calls;
// any other file is reported call by call and left as written. A second run changes nothing.

import { describe, expect, test } from 'bun:test';
import { memoryCodemodApp } from './codemod';
import { codemod } from './on-mount';
import { FROZEN_BOARD_ISLAND, FROZEN_DASHBOARD_MOTION } from './on-mount-frozen-fixture';

const ISLAND = 'apps/web/app/posts/board/board.island.tsx';
const HINT =
  'Solid 2 has no onMount — write onSettled(() => { … }), return the teardown from it instead of calling onCleanup (onSettled(() => { const stop = start(); return stop; })), and create effects and memos in the component body, where they are owned';
const notice = (line: number, why: string): string =>
  `onMount(…) at line ${line}, not moved (${why}): ${HINT}`;

const run = async (files: Record<string, string>) => {
  const app = memoryCodemodApp(files);
  return { app, result: await codemod.run(app) };
};

describe('unit · codemod on-mount', () => {
  test('is a codemod the engine can order', () => {
    expect(codemod.id).toBe('on-mount');
    expect(codemod.since).toBe('32.0.0');
  });

  test('the frozen 31.x board: its import and its call become onSettled, and only those', async () => {
    const motion = 'apps/web/app/dashboard/dashboard-motion.island.tsx';
    const { app, result } = await run({
      [ISLAND]: FROZEN_BOARD_ISLAND,
      [motion]: FROZEN_DASHBOARD_MOTION,
    });
    expect(result.changed).toEqual([ISLAND]);
    expect(app.files[ISLAND]).toBe(
      FROZEN_BOARD_ISLAND.replace('  onMount,\n', '  onSettled,\n').replace(
        '  onMount(() => {\n',
        '  onSettled(() => {\n',
      ),
    );
    expect(app.files[motion]).toBe(FROZEN_DASHBOARD_MOTION);
    expect(result.skipped).toEqual([
      {
        path: motion,
        reason: notice(
          18,
          'it calls onCleanup from solid-js, which has no owner to run under in onSettled',
        ),
      },
    ]);

    const again = await codemod.run(app);
    expect(again.changed).toEqual([]);
    expect(again.skipped).toEqual(result.skipped);
  });

  test('an alias keeps its name, and a return inside a nested function is not the callback’s', async () => {
    const source = [
      "import { createSignal, onMount as mounted } from 'solid-js';",
      'mounted(function () {',
      '  items.forEach((item) => {',
      '    return item.focus();',
      '  });',
      '});',
      '',
    ].join('\n');
    const { app, result } = await run({ 'apps/web/app/a.tsx': source });
    expect(result).toEqual({ changed: ['apps/web/app/a.tsx'], skipped: [] });
    expect(app.files['apps/web/app/a.tsx']).toBe(
      source.replace('onMount as mounted', 'onSettled as mounted'),
    );
  });

  test('a file holding one shape it cannot move is reported call by call and left whole', async () => {
    const source = [
      "import { createEffect, onMount } from 'solid-js';",
      'onMount(() => {',
      '  painted = true;',
      '});',
      'onMount(() => el.focus());',
      'onMount(start);',
      'onMount(async () => {',
      '  await load();',
      '});',
      'onMount(() => {',
      '  return stop;',
      '});',
      'onMount(() => {',
      '  createEffect(read, write);',
      '});',
      'export const later = onMount;',
      '',
    ].join('\n');
    const path = 'apps/web/app/b.tsx';
    const { app, result } = await run({ [path]: source });
    expect(app.files[path]).toBe(source);
    expect(result.changed).toEqual([]);
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      notice(5, 'its callback answers a value, which onSettled would keep as a teardown'),
      notice(6, 'its callback is not written inline'),
      notice(7, 'its callback is async, so it answers a promise'),
      notice(10, 'its callback answers a value, which onSettled would keep as a teardown'),
      notice(
        13,
        'it calls createEffect from solid-js, which has no owner to run under in onSettled',
      ),
      `onMount at line 16, not moved (it is used as a value, not called): ${HINT}`,
    ]);
  });

  test('a Solid primitive through the namespace or an optional call refuses the move', async () => {
    const source = [
      "import * as Solid from 'solid-js';",
      "import { onCleanup, onMount } from 'solid-js';",
      'onMount(() => {',
      '  Solid.onCleanup(stop);',
      '});',
      'onMount(() => {',
      '  onCleanup?.(stop);',
      '});',
      'Solid.onMount(() => {',
      '  go();',
      '});',
      '',
    ].join('\n');
    const path = 'apps/web/app/n.tsx';
    const { app, result } = await run({ [path]: source });
    expect(app.files[path]).toBe(source);
    expect(result.skipped.map((skip) => skip.reason)).toEqual([
      notice(
        3,
        'it calls Solid.onCleanup from solid-js, which has no owner to run under in onSettled',
      ),
      notice(6, 'it calls onCleanup from solid-js, which has no owner to run under in onSettled'),
      `onMount at line 9, not moved (it is reached through the solid-js namespace Solid, which this rename does not follow): ${HINT}`,
    ]);
  });

  test('onMount imported under two names is reported whole, never half-migrated', async () => {
    const source = [
      "import { onMount as a, onMount as b } from 'solid-js';",
      'a(() => {',
      '  go();',
      '});',
      'b(() => {',
      '  go();',
      '});',
      '',
    ].join('\n');
    const path = 'apps/web/app/m.tsx';
    const { app, result } = await run({ [path]: source });
    expect(app.files[path]).toBe(source);
    expect(result).toEqual({
      changed: [],
      skipped: [
        {
          path,
          reason: `onMount at line 1, not moved (onMount is imported more than once, as a, b): ${HINT}`,
        },
      ],
    });
  });

  test('a file that already names onSettled, or whose import order the rename breaks, is reported', async () => {
    const named = "import { onMount, onSettled } from 'solid-js';\nonMount(() => {\n  go();\n});\n";
    const sorted = "import { onMount, onPaint } from 'solid-js';\nonMount(() => {\n  go();\n});\n";
    const { app, result } = await run({ 'apps/web/app/c.ts': named, 'apps/web/app/d.ts': sorted });
    expect(app.files['apps/web/app/c.ts']).toBe(named);
    expect(app.files['apps/web/app/d.ts']).toBe(sorted);
    expect(result.skipped).toEqual([
      {
        path: 'apps/web/app/c.ts',
        reason: `onMount at line 1, not moved (onSettled is already a name in this file): ${HINT}`,
      },
      {
        path: 'apps/web/app/d.ts',
        reason: `onMount at line 1, not moved (renamed, it would sort after onPaint in its import): ${HINT}`,
      },
    ]);
  });

  test('another package’s onMount, a type import and node_modules are not Solid’s', async () => {
    const files = {
      'apps/web/app/e.ts': "import { onMount } from 'svelte';\nonMount(() => {\n  go();\n});\n",
      'apps/web/app/f.ts': "import type { onMount } from 'solid-js';\n",
      'packages/ui/node_modules/x/g.ts':
        "import { onMount } from 'solid-js';\nonMount(() => {});\n",
    };
    const { app, result } = await run({ ...files });
    expect(result).toEqual({ changed: [], skipped: [] });
    expect(app.files).toEqual(files);
  });

  // `onSettled` is two columns longer, and a hop runs no formatter: past the width, `x verify`'s
  // lint refuses the file the codemod wrote.
  test('an import the longer name takes past the width is laid out one name per line', async () => {
    const biome = '{ "formatter": { "indentStyle": "space", "lineWidth": 100 } }';
    const path = 'apps/web/app/w.tsx';
    const names = ['createEffect', 'createMemo', 'createSignal', 'For', 'on', 'onMount', 'Show'];
    const call = '\nonMount(() => {\n  go();\n});\n';
    const line = (all: readonly string[], tail = '') =>
      `import { ${all.join(', ')} } from 'solid-js';${tail}\n`;
    const wide = [...names, 'untrack'];
    expect(line(wide).trimEnd()).toHaveLength(99);
    const { app, result } = await run({ 'biome.json': biome, [path]: `${line(wide)}${call}` });
    expect(result).toEqual({ changed: [path], skipped: [] });
    const settled = wide.map((name) => (name === 'onMount' ? 'onSettled' : name));
    expect(app.files[path]).toBe(
      `import {\n${settled.map((name) => `  ${name},\n`).join('')}} from 'solid-js';\n${call.replace('onMount', 'onSettled')}`,
    );
    // One that still fits is renamed where it stands; one holding a comment cannot be reprinted.
    const narrow = await run({ 'biome.json': biome, [path]: `${line(names)}${call}` });
    expect(narrow.app.files[path]).toStartWith(line(names).replace('onMount', 'onSettled'));
    const noted = `import /* solid */ { ${names.join(', ')} } from 'solid-js';${call}`;
    const held = await run({ 'biome.json': biome, [path]: noted });
    expect(held.result.changed).toEqual([]);
    expect(held.result.skipped[0]?.reason).toContain("pass the formatter's 100 columns");
    expect(held.app.files[path]).toBe(noted);
  });

  test('a call whose line the longer name takes past the width is reported, not overflowed', async () => {
    const source = `import { onMount } from 'solid-js';\nonMount(function ${'n'.repeat(59)}() {\n  go();\n});\n`;
    const path = 'apps/web/app/x.tsx';
    const { app, result } = await run({ [path]: source });
    expect(source.split('\n')[1]).toHaveLength(80);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toBe(
      notice(2, "renamed, its line would pass the formatter's 80 columns"),
    );
    expect(app.files[path]).toBe(source);
  });

  test('a file that does not parse is reported and never edited', async () => {
    const source = "import { onMount } from 'solid-js';\nonMount(() => {\n  go();\n";
    const { app, result } = await run({ 'apps/web/app/h.tsx': source });
    expect(app.files['apps/web/app/h.tsx']).toBe(source);
    expect(result).toEqual({
      changed: [],
      skipped: [
        {
          path: 'apps/web/app/h.tsx',
          reason: `the file does not parse, so its onMount was not moved: ${HINT}`,
        },
      ],
    });
  });
});
