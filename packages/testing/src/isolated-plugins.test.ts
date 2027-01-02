// The per-file memory of an isolated `bun test` run. Bun 1.4.0 through 1.4.5 never freed a finished
// file's global object under `--isolate` (implied by `--parallel`, which `x test` uses) once ANY
// `Bun.plugin` load/resolve handler was registered — and the framework registers two in every file:
// the registry leak guard (preload) and render's `.tsx`/`.scss` loader. Measured on one adopter: 18
// workers climbing ~100 MB → 2.1–2.3 GB each, about 57 MB per file. The preload cleared the plugins
// after each file until Bun 1.5.0, the floor, which frees them at the isolation swap itself: the run
// below holds the RUNTIME to that, with no clearing of ours. Both runs are real `bun test` processes
// over a fixture corpus, because the leak is a property of the runner, not of a function.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no recursive delete; `rm(…, { force: true })` removes a root that may not exist.
import { rm } from 'node:fs/promises';
import { join } from 'node:path'; // why: Bun exposes no path API — nothing native joins a path.
import { ISOLATED_ENV, releasePluginsAfterIsolatedFile } from './isolated-plugins';

// One root per PROCESS: two runs of this file share a checkout, and on one fixed root a peer's
// `rm` deleted this run's corpus mid-`bun test`.
const ROOT = join(import.meta.dir, '..', '.isolated-plugins-fixture', `run-${process.pid}`);
const PRELOAD = join(import.meta.dir, 'preload.ts');
const FILES = 8;

/**
 * Each file holds ~8 MB and reports the live global objects once collection has settled. A finished
 * file's global is not free after one `Bun.gc(true)`: the collection that finds the file dead hands
 * its release to a task on the NEXT event-loop turn; only a collection after that turn frees it.
 * On an idle machine an automatic collection mid-file usually got there first; on a loaded CI
 * runner it did not, and about one run in 80 read 3 (2026-10-09, run 37935896129). Stopping at the
 * first turn that freed nothing read 2 now and then as well, since the release may take one more
 * (2027-01-01). So: collect and yield, until one is left, for 50 turns at most. A retained file is
 * there after any number of them, so it still reads one global per file.
 */
const leaky = (i: number): string => `
import '@ultimat3/render/server';
import { afterAll, expect, test } from 'bun:test';
import { heapStats } from 'bun:jsc';
const ballast = new Array(1_000_000).fill(${i});
test('holds ballast ${i}', () => { expect(ballast.length).toBe(1_000_000); });
afterAll(async () => {
  let settled = heapStats().globalObjectCount;
  for (let turn = 0; turn < 50 && settled > 1; turn += 1) {
    Bun.gc(true);
    await new Promise((next) => setImmediate(next));
    settled = heapStats().globalObjectCount;
  }
  console.log('GLOBALS=' + settled);
});
`;

const TSX = (name: string): string => `
import '@ultimat3/render/server';
import { isJsxNode } from '@ultimat3/render';
import { expect, test } from 'bun:test';
test('${name}', async () => {
  // Imported after the render loader is installed, as an app module is.
  const { Card } = await import('./card-${name}');
  expect(isJsxNode(Card({ label: '${name}' }))).toBe(true);
});
`;

const run = async (args: readonly string[], env: Record<string, string | undefined>) => {
  // Built key by key: a parent `x test` run sets the flag itself, and `undefined` must REMOVE it.
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...Bun.env, ...env })) {
    if (value !== undefined) merged[key] = value;
  }
  const child = Bun.spawn(['bun', 'test', ...args], {
    cwd: ROOT,
    env: merged,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, text: out + err };
};

beforeAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
  await Bun.write(join(ROOT, 'bunfig.toml'), `[test]\npreload = [${JSON.stringify(PRELOAD)}]\n`);
  for (let i = 0; i < FILES; i += 1) await Bun.write(join(ROOT, `leak-${i}.test.ts`), leaky(i));
  for (const name of ['a', 'b']) {
    await Bun.write(
      join(ROOT, `card-${name}.tsx`),
      'export const Card = (p: { label: string }) => <p>{p.label}</p>;\n',
    );
    await Bun.write(join(ROOT, `jsx-${name}.test.ts`), TSX(name));
  }
});

afterAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

describe('an isolated run frees each finished file', () => {
  test('live global objects stay flat across files, not one per file', async () => {
    const files = Array.from({ length: FILES }, (_, i) => `leak-${i}.test.ts`);
    const result = await run(['--parallel=1', ...files], { ULTIMATE_TEST_ISOLATED: '1' });
    expect(result.code).toBe(0);
    const counts = [...result.text.matchAll(/GLOBALS=(\d+)/g)].map((m) => Number(m[1]));
    expect(counts).toHaveLength(FILES);
    // One: the running file's own. Bun 1.4.4 with no release of ours read 1, then 2 for every
    // later file (2026-12-19); 1.5.0 frees the finished file at the swap and reads 1 throughout.
    expect(Math.max(...counts)).toBe(1);
  }, 120_000);
});

describe('a shared run keeps its plugins', () => {
  // Cleared in a shared process, render's loader would stay `installed` with no plugin behind it,
  // and the next `.tsx` file would compile with Bun's classic factory: `__xh is not defined`.
  test('without the flag, a second .tsx file still compiles with the render loader', async () => {
    const result = await run(['jsx-a.test.ts', 'jsx-b.test.ts'], {
      ULTIMATE_TEST_ISOLATED: undefined,
    });
    expect(result.text).not.toContain('is not defined');
    expect(result.code).toBe(0);
  }, 120_000);
});

// Kept for the deprecation window only: an app's preload that still calls it installs nothing.
describe('releasePluginsAfterIsolatedFile', () => {
  test('installs no hook, even in an isolated run', () => {
    const hooked: (() => void)[] = [];
    const plugin = { clearAll: (): void => expect.unreachable('no plugin is cleared') };
    const after = (hook: () => void): void => void hooked.push(hook);
    expect(releasePluginsAfterIsolatedFile({ [ISOLATED_ENV]: '1' }, after, plugin)).toBe(false);
    expect(hooked).toEqual([]);
  });
});

// `x test` sets the variable and this package's preload reads it: a second spelling on either side
// is a rename that compiles and silently turns every isolated-only branch of the preload off.
describe('ISOLATED_ENV is spelled once', () => {
  test('no framework source outside isolated-plugins.ts writes the name as a literal', async () => {
    const packages = join(import.meta.dir, '..', '..');
    const spelled: string[] = [];
    for await (const path of new Bun.Glob('*/src/**/*.{ts,tsx}').scan({ cwd: packages })) {
      if (path.endsWith('.test.ts') || path === 'testing/src/isolated-plugins.ts') continue;
      // The env-name registry lists every name the framework reads and reads none of them itself;
      // `scripts/framework-env.ts` holds it to the reads, this one included.
      if (path === 'core/src/framework-env.ts') continue;
      if ((await Bun.file(join(packages, path)).text()).includes(`'${ISOLATED_ENV}'`)) {
        spelled.push(path);
      }
    }
    expect(spelled).toEqual([]);
  });
});
