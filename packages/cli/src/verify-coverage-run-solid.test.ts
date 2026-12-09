// The whole chain on a real Solid island: `runCovered` → `mountIsland` → `buildIslands` with the
// coverage build → the recorded map → the lines `mount` and the component ran, counted for the
// `.island.tsx` file itself. What an app's `unit` step does, on one island.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no recursive delete.
import { rm } from 'node:fs/promises';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { exec } from './exec';
import { processRoot } from './process-root-fixture';
import { runCovered } from './verify-coverage-run';

// Under this package, so the build resolves `solid-js` the way an app's does.
const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'coverage-run'));
const ISLAND = 'apps/web/app/badge.island.tsx';
const SOURCE = [
  "import { render } from '@solidjs/web';",
  '',
  'function Badge(props: { n: number }) {',
  "  const label = 'n=' + String(props.n);",
  // Solid 2's compiler appends the template's setup to the statement BEFORE the JSX, so that
  // line's text moves in the build; this one takes it and keeps line 4 the component's own. A
  // guard and not a declaration: Bun folds a declaration that only reads `label` into line 4.
  "  if (label === '') return null;",
  '  return <b class="badge">{label}</b>;',
  '}',
  '',
  'export function mount(el: HTMLElement, props: { n: number }) {',
  '  const n = props.n;',
  '  return render(() => <Badge n={n} />, el);',
  '}',
  '',
].join('\n');

const TEST = [
  "import { expect, test } from 'bun:test';",
  `import { buildIslands } from ${JSON.stringify(join(import.meta.dir, 'island-bundle.ts'))};`,
  `import { mountIsland } from ${JSON.stringify(join(import.meta.dir, '..', '..', 'testing', 'src', 'fixture-island.ts'))};`,
  "test('badge', async () => {",
  `  const mounted = await mountIsland({ build: buildIslands, root: process.cwd(), file: ${JSON.stringify(ISLAND)}, props: { n: 2 } });`,
  "  expect(mounted.text('b')).toBe('n=2');",
  '  mounted[Symbol.dispose]();',
  // A mount's budget, not bun's 5 s: under coverage it runs two builds (covered and shipped), and
  // a loaded runner took longer than 5 s for them (the packages shard, 2026-11-17).
  '}, 60_000);',
  '',
].join('\n');

describe('runCovered over a Solid island built by buildIslands', () => {
  test("the component's and mount's lines count for the .island.tsx source", async () => {
    await rm(ROOT, { recursive: true, force: true });
    try {
      await Bun.write(join(ROOT, 'package.json'), JSON.stringify({ name: 'coverage-run' }));
      await Bun.write(join(ROOT, ISLAND), SOURCE);
      await Bun.write(join(ROOT, 'apps/web/app/badge.island.test.ts'), TEST);
      const run = await runCovered({
        root: ROOT,
        runner: exec,
        files: ['apps/web/app/badge.island.test.ts'],
        workers: 1,
      });
      expect(run.output ?? '').toBe('');
      expect(run.ok).toBe(true);
      const island = run.coverage[ISLAND];
      if (island === undefined) expect.unreachable('the mount credited nothing to the island');
      // Line 4 is the component body, line 10 mount's: neither runs anywhere but the chunk. A line
      // Babel rewrote (the setup on 5, the JSX on 11) holds other text in the build and is
      // credited nothing.
      expect(island.hit).toEqual(expect.arrayContaining([4, 10]));
      expect(island.hit).not.toContain(11);
    } finally {
      await rm(ROOT, { recursive: true, force: true });
    }
  }, 120_000);
});
