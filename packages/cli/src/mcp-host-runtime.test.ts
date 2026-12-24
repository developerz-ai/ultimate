// `x mcp serve` boots the app's services on first use — with the app's `runtime.ts`, as `x dev`
// does: a KMS-keyed app's dev server asked the env/file key, and ran on the system clock.

import { afterAll, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { ambientClock } from '@ultimat3/core';
import { resolveQueryLimits } from '@ultimat3/mcp';
import { tempTrees } from '@ultimat3/testing';
import { lazyServices } from './mcp-host-db';

// Under this package's ignored `.x/fixtures/`: a child resolves `@ultimat3/*` from the workspace.
const trees = tempTrees({ inPackage: join(import.meta.dir, '..') });
afterAll(() => trees.dispose());

test("the lazy boot honours runtime.ts: its clock while running, the system's after", async () => {
  // Inside this package, so the fixture's `@ultimat3/core` import resolves.
  const root = trees.make('mcp-runtime-fixture-');
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'mcp-runtime' };\n");
  await Bun.write(
    join(root, 'apps/web/runtime.ts'),
    "import { frozenClock } from '@ultimat3/core';\nexport const runtime = { clock: frozenClock('2031-01-02T03:04:05Z') };\n",
  );
  const lazy = lazyServices({ root, env: { ULTIMATE_ENV: 'development' } });
  const holderOfPgdata = join(root, '.x/pgdata/postmaster.pid');
  try {
    // Two at once share one boot; the clock is the app's until the last of them is answered.
    const seen = await Promise.all(
      [1, 2].map(() =>
        lazy.use(async () => [
          ambientClock().now().toISOString(),
          await Bun.file(holderOfPgdata).exists(),
        ]),
      ),
    );
    expect(seen).toEqual([
      ['2031-01-02T03:04:05.000Z', true],
      ['2031-01-02T03:04:05.000Z', true],
    ]);
    // Released with the call, not at the end of the session: an `x dev` started now is the only
    // opener. A held one lost its rows (2026-12-24).
    expect(ambientClock().now().getUTCFullYear()).not.toBe(2031);
    expect(await Bun.file(holderOfPgdata).exists()).toBe(false);
    // And opened again for the next call.
    const limits = resolveQueryLimits(1);
    const { rows } = await lazy.use(({ read }) => read('select 1 as one', limits));
    expect(rows).toEqual([[1]]);
  } finally {
    await lazy.close();
  }
  expect(ambientClock().now().getUTCFullYear()).not.toBe(2031);
}, 60_000);

test('a host closed while its last call lets the database go waits for that too', async () => {
  const root = trees.make('mcp-close-fixture-');
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'mcp-close' };\n");
  const lazy = lazyServices({ root, env: { ULTIMATE_ENV: 'development' } });
  const order: string[] = [];
  const ran = Promise.withResolvers<void>();
  // A call settles once the database it was the last to use is let go.
  const call = lazy.use(async () => ran.resolve()).then(() => order.push('let go'));
  await ran.promise;
  // Past the microtasks that end the call and no timer: its release has begun and is not done.
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  expect(order).toEqual([]);
  await lazy.close();
  order.push('closed');
  await call;
  expect(order).toEqual(['let go', 'closed']);
}, 60_000);
