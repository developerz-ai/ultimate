// Islands sharing Solid's BYTES keep their own Solid, on real builds: a frame's island that throws
// or waits must not freeze or delay the page's. One shared instance did both — an uncaught error in
// an effect halts the whole reactive system it happened in, and a pending read holds back every
// write of its tick.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no recursive delete; `rm(…, { force: true })` removes a root that may not exist.
import { rm } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import type { IslandBundle } from './island-bundle';
import { buildIslands, writeIslands } from './island-bundle';
import { clearIslandChunkCache } from './island-identity';
import { isVendorChunk } from './island-vendor';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'route-share-isolation'));
const PAGE = 'apps/web/app/feed/page.tsx';
const FRAME_ISLAND = '~/apps/web/shared/bell.island.tsx';

/** Throws from an effect on `fail()`, and leaves a read pending for good on `wait()`. */
const BELL = `
import { createEffect, createMemo, createRenderEffect, createRoot, createSignal, flush } from 'solid-js';
export function mount() {
  const [failed, setFailed] = createSignal(false);
  const [waiting, setWaiting] = createSignal(false);
  createRoot(() => {
    createEffect(() => failed(), (now) => { if (now) throw new TypeError('the bell broke'); });
    // Answered once, then asked again and never answered: what a refetch on a dead network is.
    const read = createMemo(() => (waiting() ? new Promise<number>(() => {}) : Promise.resolve(0)));
    createRenderEffect(() => read(), () => {});
  });
  flush();
  return {
    fail: () => { setFailed(true); flush(); },
    wait: () => { setWaiting(true); },
  };
}
`;
/** `twins` split one chunk between them, so one group's Solid is asked for from three files. */
const twin = (name: string): string => `
import { createSignal, flush } from 'solid-js';
import { watched } from './watched';
export function mount() {
  const [count, setCount] = createSignal(0);
  const seen = watched(count);
  flush();
  return { name: '${name}', seen, count, set: (to: number) => { setCount(to); flush(); } };
}
`;
const WATCHED = `
import { createEffect, createRoot } from 'solid-js';
export function watched(read: () => number): number[] {
  const seen: number[] = [];
  createRoot(() => { createEffect(() => read(), (now) => { seen.push(now); }); });
  return seen;
}
`;

interface Bell {
  readonly fail: () => void;
  readonly wait: () => void;
}
interface Twin {
  readonly seen: readonly number[];
  readonly count: () => number;
  readonly set: (to: number) => void;
}

/** What the app may say: nothing (a vendor for this route), or one vendor for every route. */
const MODES = [undefined, true] as const;
const bundles = new Map<boolean | undefined, IslandBundle>();
let bundle: IslandBundle;
let run = 0;

/** The page's islands as one document would run them: fresh module instances per call. */
async function openPage(): Promise<{ bell: Bell; list: Twin; tools: Twin }> {
  const out = join(ROOT, 'out', String(run++));
  await writeIslands(bundle, out);
  const resolve = bundle.resolverFor(PAGE);
  const mounted = async (src: string): Promise<unknown> =>
    ((await import(join(out, resolve(src).slice(1)))) as { mount: () => unknown }).mount();
  return {
    bell: (await mounted(FRAME_ISLAND)) as Bell,
    list: (await mounted('./list.island.tsx')) as Twin,
    tools: (await mounted('./tools.island.tsx')) as Twin,
  };
}

const reportError = Reflect.get(globalThis, 'reportError');

beforeAll(async () => {
  // Solid hands a halt's cause to the page's uncaught-error channel; here it is the test's input.
  Reflect.set(globalThis, 'reportError', () => undefined);
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
  const write = (path: string, source: string) => Bun.write(join(ROOT, path), source);
  await write('package.json', JSON.stringify({ name: 'route-share-isolation-fixture' }));
  await write('apps/web/shared/bell.island.tsx', BELL);
  await write(
    'apps/web/shared/frame.tsx',
    `const Bell = island({ src: '${FRAME_ISLAND}' });\nexport const Frame = (p: { children: unknown }) => <div><Bell />{p.children}</div>;\n`,
  );
  await write('apps/web/app/feed/watched.ts', WATCHED);
  await write('apps/web/app/feed/list.island.tsx', twin('list'));
  await write('apps/web/app/feed/tools.island.tsx', twin('tools'));
  await write(
    PAGE,
    `import { Frame } from '../../shared/frame';
const List = island({ src: './list.island.tsx' });
const Tools = island({ src: './tools.island.tsx' });
export const Page = () => <Frame><List /><Tools /></Frame>;
`,
  );
  for (const vendorSolid of MODES) {
    const asked = vendorSolid === undefined ? {} : { vendorSolid };
    bundles.set(vendorSolid, await buildIslands(ROOT, { reuse: false, ...asked }));
  }
}, 60_000);

afterAll(async () => {
  Reflect.set(globalThis, 'reportError', reportError);
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
});

describe.each([...MODES])('islands that share one Solid download, vendorSolid: %p', (mode) => {
  beforeEach(() => {
    bundle = bundles.get(mode) ?? expect.unreachable('no bundle was built');
  });

  test('the page loads one vendor for every island on it', () => {
    const resolve = bundle.resolverFor(PAGE);
    const loads = [FRAME_ISLAND, './list.island.tsx', './tools.island.tsx'].map((src) =>
      (bundle.chunkAt(resolve(src))?.imports ?? []).filter(isVendorChunk),
    );
    expect(loads[0]).toHaveLength(1);
    expect(loads).toEqual([loads[0] ?? [], loads[0] ?? [], loads[0] ?? []]);
  });

  test('an uncaught error in one leaves the others updating', async () => {
    const { bell, list } = await openPage();
    list.set(1);
    expect(() => bell.fail()).toThrow('the bell broke');
    list.set(2);
    expect(list.seen).toEqual([0, 1, 2]);
  });

  test('a read pending in one never holds back a write of the same tick in another', async () => {
    const { bell, list } = await openPage();
    // The first answer lands on a microtask of its own.
    await Bun.sleep(0);
    bell.wait();
    list.set(1);
    expect([list.seen, list.count()]).toEqual([[0, 1], 1]);
  });

  test('the files of one group are one Solid: an effect in its shared chunk follows an entry', async () => {
    // `watched.ts` is the chunk both entries import; a Solid of its own would never see the write.
    const { list, tools } = await openPage();
    list.set(1);
    tools.set(5);
    expect([list.seen, tools.seen]).toEqual([
      [0, 1],
      [0, 5],
    ]);
  });
});
