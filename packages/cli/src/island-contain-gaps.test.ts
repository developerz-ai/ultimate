// What `island-contain.ts` leaves open, asserted as it is today: the pin of the Known-Gaps row on
// island errors. A red test here is a gap that closed: delete the row with it.

import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
// why: Bun ships no recursive delete; `rm(…, { force: true })` removes a root that may not exist.
import { rm } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import { mountIsland } from '@ultimat3/testing';
import { buildIslands, writeIslands } from './island-bundle';
import { clearIslandChunkCache } from './island-identity';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'contain-gaps'));
const FILE = 'apps/web/app/post/alone.island.tsx';

/** The one island of its app: built alone, on a Solid of its own, with no plugin in between. */
const ALONE = `
import { createEffect, createSignal } from 'solid-js';
import { render } from '@solidjs/web';
export function mount(el: HTMLElement) {
  const [step, setStep] = createSignal(0);
  return render(() => {
    createEffect(() => { if (step() === 1) throw new TypeError('compute'); }, () => {});
    return <button onClick={() => setStep(step() + 1)}>{step()}</button>;
  }, el);
}
`;

/** Two islands of one page that write their own DOM: a group, and no `render` in it. */
const BARE = `
import { createEffect, createRoot, createSignal } from 'solid-js';
export function mount(el: HTMLElement) {
  const [step, setStep] = createSignal(0);
  createRoot(() => {
    createEffect(() => step(), (now) => {
      if (now === 9) throw new TypeError('bare');
      el.textContent = String(now);
    });
  });
  return setStep;
}
`;

const nativeMicrotask = globalThis.queueMicrotask;
const logged = spyOn(console, 'error').mockImplementation(() => {});

beforeAll(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
  await Bun.write(join(ROOT, 'package.json'), JSON.stringify({ name: 'contain-gaps-fixture' }));
  await Bun.write(join(ROOT, FILE), ALONE);
});

afterAll(async () => {
  logged.mockRestore();
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
});

test('known gap: a throw in an effect`s compute function reaches the console and no reporter', async () => {
  const reported: string[] = [];
  using page = await mountIsland({
    build: (root) => buildIslands(root, { reuse: false }),
    root: ROOT,
    file: FILE,
    globals: { reportError: (error: Error) => reported.push(error.message) },
  });
  for (const shown of ['1', '2']) {
    page.fire('button', 'click');
    await Bun.sleep(0);
    // The island itself goes on: what is lost is the report.
    expect(page.text('button')).toBe(shown);
  }
  expect(reported).toEqual([]);
  expect(logged.mock.calls.flat().map(String).join(' ')).toContain('compute');
}, 60_000);

test('known gap: in a group that draws nothing with render, an ownerless root stops every island', async () => {
  const root = join(ROOT, 'bare');
  const PAGE = 'apps/web/app/post/page.tsx';
  await Bun.write(join(root, 'package.json'), JSON.stringify({ name: 'contain-bare-gap' }));
  await Bun.write(join(root, 'apps/web/app/post/one.island.tsx'), BARE);
  await Bun.write(join(root, 'apps/web/app/post/two.island.tsx'), BARE);
  await Bun.write(
    join(root, PAGE),
    "island({ src: './one.island.tsx' });\nisland({ src: './two.island.tsx' });\n",
  );
  const bundle = await buildIslands(root, { reuse: false });
  const reported: string[] = [];
  // Installs the document and the globals; its own mount is not looked at.
  using _page = await mountIsland({
    build: async () => bundle,
    root,
    file: 'apps/web/app/post/one.island.tsx',
    globals: {
      reportError: (error: Error) => reported.push(error.message),
      // Solid's flush throws what halted it, which a browser hands to the same `error` event.
      queueMicrotask: (task: () => void) =>
        nativeMicrotask(() => {
          try {
            task();
          } catch {}
        }),
    },
  });
  const out = join(ROOT, 'out', crypto.randomUUID());
  await writeIslands(bundle, out);
  const open = async (name: string, el: HTMLElement): Promise<(to: number) => void> => {
    const url = bundle.resolverFor(PAGE)(`./${name}.island.tsx`).slice(1);
    return ((await import(join(out, url))) as { mount: (el: HTMLElement) => () => void }).mount(el);
  };
  const other = document.createElement('div');
  const fail = await open('one', document.createElement('div'));
  const set = await open('two', other);
  set(1);
  await Bun.sleep(0);
  expect(other.textContent).toBe('1');
  fail(9);
  await Bun.sleep(0);
  set(2);
  await Bun.sleep(0);
  expect([other.textContent, reported]).toEqual(['1', ['bare']]);
}, 60_000);
