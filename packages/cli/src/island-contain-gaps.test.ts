// What `island-contain.ts` leaves open, asserted as it is today: the pins of the Known-Gaps row on
// island errors. A red test here is a gap that closed: delete the row with it.

import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from 'bun:test';
// why: Bun ships no recursive delete; `rm(…, { force: true })` removes a root that may not exist.
import { rm } from 'node:fs/promises';
// why: Bun exposes no path API — nothing native joins a directory to a file.
import { join } from 'node:path';
import type { MountedIsland } from '@ultimat3/testing';
import { mountIsland } from '@ultimat3/testing';
import type { IslandBundle } from './island-bundle';
import { buildIslands, writeIslands } from './island-bundle';
import { clearIslandChunkCache } from './island-identity';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'contain-gaps'));
const PAGE = 'apps/web/app/post/page.tsx';

const FAILS = `
import { createEffect, createRoot, createSignal } from 'solid-js';
import { render } from '@solidjs/web';
export function mount(el: HTMLElement, { at }: { at: string }) {
  const [step, setStep] = createSignal(0);
  const boom = (now: number) => { if (now === 1) throw new TypeError(at); };
  if (at === 'outside') createRoot(() => { createEffect(() => step(), boom); });
  render(() => {
    if (at === 'compute') createEffect(() => { boom(step()); return 0; }, () => {});
    return <p>{step()}</p>;
  }, el);
  return setStep;
}
`;
const NEIGHBOUR = `
import { createSignal } from 'solid-js';
import { render } from '@solidjs/web';
export function mount(el: HTMLElement) {
  const [count, setCount] = createSignal(0);
  render(() => <b>{count()}</b>, el);
  return setCount;
}
`;

type Set = (value: number) => void;

let bundle: IslandBundle;
let page: MountedIsland | undefined;
let run = 0;
const reported: string[] = [];
const uncaught: string[] = [];
const nativeMicrotask = globalThis.queueMicrotask;
const logged = spyOn(console, 'error').mockImplementation(() => {});

/** One turn of the event loop: every microtask Solid's flush and a report are queued on. */
const settled = (): Promise<void> => Bun.sleep(0);

/** Both islands on one document; the failing one's error reached, then its neighbour written. */
async function failBeside(at: 'outside' | 'compute'): Promise<string | null> {
  page = await mountIsland({
    build: async () => bundle,
    root: ROOT,
    file: 'apps/web/app/post/neighbour.island.tsx',
    globals: {
      reportError: (error: Error) => reported.push(error.message),
      // The browser's `error` event, which `clientErrors` also hears: a throw out of Solid's flush.
      queueMicrotask: (task: () => void) =>
        nativeMicrotask(() => {
          try {
            task();
          } catch (error) {
            uncaught.push(error instanceof Error ? error.message : 'not an Error');
          }
        }),
    },
  });
  const out = join(ROOT, 'out', String(run++));
  await writeIslands(bundle, out);
  const resolve = bundle.resolverFor(PAGE);
  const mount = async (name: string, el: HTMLElement): Promise<Set> => {
    const chunk = (await import(join(out, resolve(`./${name}.island.tsx`).slice(1)))) as {
      mount: (el: HTMLElement, props: object) => Set;
    };
    return chunk.mount(el, { at });
  };
  const other = document.createElement('div');
  const go = await mount('fails', document.createElement('div'));
  const set = await mount('neighbour', other);
  await settled();
  set(1);
  await settled();
  expect(other.textContent).toBe('1');
  go(1);
  await settled();
  set(2);
  await settled();
  return other.textContent;
}

beforeAll(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
  const write = (path: string, source: string) => Bun.write(join(ROOT, path), source);
  await write('package.json', JSON.stringify({ name: 'contain-gaps-fixture' }));
  await write('apps/web/app/post/fails.island.tsx', FAILS);
  await write('apps/web/app/post/neighbour.island.tsx', NEIGHBOUR);
  await write(
    PAGE,
    ['fails', 'neighbour'].map((name) => `island({ src: './${name}.island.tsx' });\n`).join(''),
  );
  bundle = await buildIslands(ROOT, { reuse: false });
}, 60_000);

beforeEach(() => {
  reported.length = 0;
  uncaught.length = 0;
  logged.mockClear();
});

afterEach(() => {
  page?.[Symbol.dispose]();
  page = undefined;
});

afterAll(async () => {
  logged.mockRestore();
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
});

test('known gap: an effect rooted outside render stops every island of its group', async () => {
  // Reported, unlike the case below: what is lost is the neighbour, which stays at its last value.
  expect(await failBeside('outside')).toBe('1');
  expect([...uncaught, ...reported]).toContain('outside');
});

test('known gap: a throw in an effect`s compute function reaches the console and no reporter', async () => {
  expect(await failBeside('compute')).toBe('2');
  expect([...uncaught, ...reported]).toEqual([]);
  expect(logged.mock.calls.flat().map(String).join(' ')).toContain('compute');
});
