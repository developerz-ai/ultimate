// An error one island of a route group never catches stays in it, on real builds of a group: its
// neighbours, which run on the same Solid, keep updating, and the page hears of it once. Before,
// Solid halted the whole system it happened in, so one island's bug froze the page's others.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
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

const ROOT = processRoot(join(import.meta.dir, '..', '.island-fixture', 'contain'));
const PAGE = 'apps/web/app/post/page.tsx';

/** One island per error site: `go(1)` reaches it, `go(2)` is a value it can draw again. */
const FAILS = `
import { createEffect, createMemo, createRoot, createSignal, Show } from 'solid-js';
import { render } from '@solidjs/web';
const boom = (at: string): never => { throw new TypeError(at); };
const Boom = () => boom('component');
export function mount(el: HTMLElement, { at }: { at: string }) {
  const [step, setStep] = createSignal(0);
  const bad = (site: string) => at === site && step() === 1;
  const stop = render(() => {
    if (at === 'first component') boom(at);
    if (at === 'effect') createEffect(() => step(), (now) => { if (now === 1) boom(at); });
    if (at === 'first effect') createEffect(() => step(), () => { boom(at); });
    if (at === 'inner root') {
      createRoot(() => { createEffect(() => step(), (now) => { if (now === 1) boom(at); }); });
    }
    const later = createMemo(async () => { const now = step(); await 0; if (bad('async') || (at === 'async' && now === 1)) boom(at); return now; });
    return (
      <div>
        <p>{at === 'first expression' || bad('expression') ? boom(at) : step()}</p>
        <Show when={bad('component')}><Boom /></Show>
        <Show when={at === 'async'}><i>{later()}</i></Show>
      </div>
    );
  }, el);
  return { go: setStep, stop };
}
`;
/** Draws a signal of its own, and one its neighbour holds in a module both import. */
const NEIGHBOUR = `
import { createSignal } from 'solid-js';
import { render } from '@solidjs/web';
import { picked } from './picked';
let runs = 0;
export function mount(el: HTMLElement) {
  const [count, setCount] = createSignal(0);
  // Read at the root itself: Solid runs a root's code once, whatever it reads.
  const stop = render(() => { runs += 1; count(); return <b>{count()}:{picked[0]()}</b>; }, el);
  return { set: setCount, stop, runs: () => runs };
}
`;
const PICKER = `
import { render } from '@solidjs/web';
import { picked } from './picked';
export function mount(el: HTMLElement) {
  const stop = render(() => <u>{picked[0]()}</u>, el);
  return { pick: picked[1], stop };
}
`;

interface Failing {
  readonly go: (step: number) => void;
}
interface Neighbour {
  readonly set: (count: number) => void;
  readonly runs: () => number;
}
interface Picker {
  readonly pick: (to: string) => void;
}

/** Installs the document every host below is made from; its own island is not looked at. */
let page: MountedIsland | undefined;
let bundle: IslandBundle;
let reported: string[] = [];
let run = 0;

/** One turn of the event loop: every microtask Solid's flush and a report are queued on. */
const settled = (): Promise<void> => Bun.sleep(0);
const host = (): HTMLElement => {
  const el = document.createElement('div');
  const server = document.createElement('span');
  server.textContent = 'server ';
  el.appendChild(server);
  return el;
};

/** The page's islands as one document runs them: fresh module instances per call. */
async function openPage() {
  page = await mountIsland({
    build: async () => bundle,
    root: ROOT,
    file: 'apps/web/app/post/picker.island.tsx',
    globals: { reportError: (error: Error) => reported.push(error.message) },
  });
  const out = join(ROOT, 'out', String(run++));
  await writeIslands(bundle, out);
  const resolve = bundle.resolverFor(PAGE);
  return async <T>(name: string, el: HTMLElement, props = {}): Promise<T> => {
    const url = resolve(`./${name}.island.tsx`);
    const island = (await import(join(out, url.slice(1)))) as {
      mount: (el: HTMLElement, props: object) => T;
    };
    return island.mount(el, props);
  };
}

beforeAll(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
  const write = (path: string, source: string) => Bun.write(join(ROOT, path), source);
  await write('package.json', JSON.stringify({ name: 'contain-fixture' }));
  await write(
    'apps/web/app/post/picked.ts',
    `import { createSignal } from 'solid-js';\nexport const picked = createSignal('none');\n`,
  );
  await write('apps/web/app/post/fails.island.tsx', FAILS);
  await write('apps/web/app/post/neighbour.island.tsx', NEIGHBOUR);
  await write('apps/web/app/post/picker.island.tsx', PICKER);
  await write(
    PAGE,
    ['fails', 'neighbour', 'picker']
      .map((name) => `island({ src: './${name}.island.tsx' });\n`)
      .join(''),
  );
  bundle = await buildIslands(ROOT, { reuse: false });
}, 60_000);

beforeEach(() => {
  reported = [];
});

afterEach(() => {
  page?.[Symbol.dispose]();
  page = undefined;
});

afterAll(async () => {
  clearIslandChunkCache();
  await rm(ROOT, { recursive: true, force: true });
});

describe('an uncaught error in one island of a route group', () => {
  test.each(['effect', 'expression', 'component', 'async', 'inner root'])(
    'on update, in the %s: is reported once, and the others keep updating',
    async (at) => {
      const mount = await openPage();
      const [failing, other] = [host(), host()];
      const { go } = await mount<Failing>('fails', failing, { at });
      const { set } = await mount<Neighbour>('neighbour', other);
      await settled();
      set(1);
      await settled();
      go(1);
      await settled();
      set(2);
      await settled();
      expect(other.textContent).toBe('server 2:none');
      expect(reported).toEqual([at]);
      expect(failing.textContent).toStartWith('server ');
      // And the island itself draws the next value it can.
      go(2);
      await settled();
      expect(failing.textContent).toStartWith('server 2');
    },
  );

  test.each(['first component', 'first expression', 'first effect'])(
    'on mount, in the %s: mount throws it, and what the island had is put back',
    async (at) => {
      const mount = await openPage();
      const [failing, other] = [host(), host()];
      const { set } = await mount<Neighbour>('neighbour', other);
      await expect(mount<Failing>('fails', failing, { at })).rejects.toThrow(at);
      expect(failing.textContent).toBe('server ');
      expect(reported).toEqual([]);
      set(1);
      await settled();
      expect(other.textContent).toBe('server 1:none');
    },
  );
});

describe('what containing them leaves as it was', () => {
  test('islands of one group still share a signal through a module both import', async () => {
    const mount = await openPage();
    const [other, picker] = [host(), host()];
    await mount<Neighbour>('neighbour', other);
    const { pick } = await mount<Picker>('picker', picker);
    pick('blue');
    await settled();
    expect([other.textContent, picker.textContent]).toEqual(['server 0:blue', 'server blue']);
  });

  test("a root's code runs once, whatever signals it reads", async () => {
    const mount = await openPage();
    const { set, runs } = await mount<Neighbour>('neighbour', host());
    set(1);
    await settled();
    expect(runs()).toBe(1);
  });

  test('an island built alone carries none of it', async () => {
    const alone = await buildIslands(ROOT, {
      reuse: false,
      only: 'apps/web/app/post/picker.island.tsx',
    });
    // The wrapper's own probe; Solid's halt spells it `globalThis.reportError`.
    const contains = (code: string): boolean => /typeof reportError\b/.test(code);
    expect(bundle.shared.some((one) => contains(one.code))).toBe(true);
    expect(alone.chunks.map((one) => contains(one.code))).toEqual([false]);
  });
});
