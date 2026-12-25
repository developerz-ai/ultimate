// An island whose chunk request failed once: the next press asks for it again, and mounts, and the
// runtime asks once by itself. The runtime's own text, its `import()`, its `fetch` and its timers
// answered here, so that a test decides which request fails and when a moment has passed.

import { afterEach, expect, test } from 'bun:test';
import type { HydrateStrategy } from '@ultimat3/core';
import { hydrateRuntime } from './hydrate';
import { FakeElement } from './hydrate-replay-fixture';
import { disposeIslands } from './island-dispose';

type Strategy = Exclude<HydrateStrategy, 'never'>;
const globals = globalThis as unknown as Record<string, unknown>;
const STUBBED = ['document', 'window', 'requestIdleCallback', 'IntersectionObserver', '__xImport'];
const before = new Map(STUBBED.map((name) => [name, globals[name]]));
afterEach(() => {
  for (const [name, value] of before) globals[name] = value;
});

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** `answers`, one a request: the chunk arrives, never arrives, or arrives and its `mount` throws. */
async function page(strategy: Strategy, answers: readonly ('ok' | 'gone' | 'throws')[]) {
  const root = new FakeElement('div');
  const button = new FakeElement('button');
  root.appendChild(button);
  root.setAttribute('data-x-entry', '/islands/like.js');
  let asked = 0;
  let mounts = 0;
  let inView: ((entries: readonly { isIntersecting: boolean }[]) => void) | undefined;
  let idle = (): void => undefined;
  globals['__xImport'] = () => {
    const answer = answers[asked] ?? 'gone';
    asked += 1;
    if (answer === 'gone') return Promise.reject(new TypeError('Failed to fetch'));
    const mount = (): unknown => {
      if (answer === 'throws') return Promise.reject(new TypeError('mount threw'));
      mounts += 1;
      return undefined;
    };
    return Promise.resolve({ mount });
  };
  globals['document'] = {
    querySelectorAll: (selector: string) => (selector.includes(`"${strategy}"`) ? [root] : []),
    querySelector: () => null,
  };
  globals['requestIdleCallback'] = (go: () => void) => {
    idle = go;
  };
  globals['window'] = globals;
  globals['IntersectionObserver'] = class {
    constructor(seen: typeof inView) {
      inView = seen;
    }
    observe(): void {}
    disconnect(): void {
      inView = undefined;
    }
  };
  const directive = { islandId: 'like-1', strategy, entry: '/islands/like.js' };
  const script = hydrateRuntime([directive]);
  const source = script.slice(script.indexOf('>') + 1, script.lastIndexOf('</'));
  const timers: { run: () => void; ms: number }[] = [];
  const online = new Set<() => void>();
  const looked: string[] = [];
  let look = (): Promise<Response> => Promise.reject(new TypeError('Failed to fetch'));
  const world = {
    setTimeout: (run: () => void, ms: number) => timers.push({ run, ms }),
    clearTimeout: (id: number | undefined) => {
      if (id !== undefined) timers[id - 1] = { run: () => undefined, ms: -1 };
    },
    addEventListener: (type: string, heard: () => void) => {
      if (type === 'online') online.add(heard);
    },
    removeEventListener: (_type: string, heard: () => void) => online.delete(heard),
    fetch: (url: string) => {
      looked.push(url);
      return look();
    },
  };
  new Function(...Object.keys(world), source.replace('import(', '__xImport('))(
    ...Object.values(world),
  );
  return {
    root,
    looked,
    /** What a look at the chunk's own address answers from here on. */
    answering: (status: number, headers: Record<string, string> = {}) => {
      look = () => Promise.resolve(new Response('', { status, headers }));
    },
    /** The next timer's wait in seconds, once it has passed; `undefined` when none is set. */
    pass: async () => {
      const at = timers.findIndex(({ ms }) => ms >= 0);
      const next = timers[at];
      if (next === undefined) return undefined;
      timers[at] = { run: () => undefined, ms: -1 };
      next.run();
      await settle();
      return next.ms / 1000;
    },
    connected: async () => {
      for (const heard of [...online]) heard();
      await settle();
    },
    press: async () => {
      root.fire('click', { target: button });
      await settle();
    },
    idle: async () => {
      idle();
      await settle();
    },
    /** Scrolled out of view, and back into it. */
    scroll: async () => {
      inView?.([{ isIntersecting: false }]);
      inView?.([{ isIntersecting: true }]);
      await settle();
    },
    watched: () => inView !== undefined,
    asked: () => asked,
    mounts: () => mounts,
    pressed: () => button.delivered.length,
  };
}

test('interaction: the press after a failed request asks again, and is the one replayed', async () => {
  const p = await page('interaction', ['gone', 'ok']);
  await p.press();
  expect(p.root.getAttribute('data-x-failed')).toBe('Failed to fetch');
  await p.press();
  expect([p.asked(), p.mounts(), p.pressed()]).toEqual([2, 1, 1]);
  expect(p.root.getAttribute('data-x-failed')).toBeNull();
  expect(p.root.getAttribute('data-x-mounted')).toBe('');
  expect(p.root.listening()).toEqual([]);
});

test('idle: a failed request before any press costs the visitor nothing', async () => {
  const p = await page('idle', ['gone', 'ok']);
  await p.idle();
  await p.press();
  expect([p.asked(), p.mounts(), p.pressed()]).toEqual([2, 1, 1]);
});

test.each<Strategy>(['interaction', 'idle'])(
  '%s: two presses during one failing request are one request, and neither is replayed later',
  async (strategy) => {
    const p = await page(strategy, ['gone', 'ok']);
    void p.press();
    await p.press();
    expect(p.asked()).toBe(1);
    await p.press();
    expect([p.asked(), p.mounts(), p.pressed()]).toEqual([2, 1, 1]);
  },
);

test('a chunk that is gone for good is asked for by a press, and not by itself', async () => {
  for (const strategy of ['interaction', 'idle', 'visible'] as const) {
    const p = await page(strategy, []);
    p.answering(404);
    if (strategy === 'visible') await p.scroll();
    else await p.press();
    // One look at its address, which says 404, and no timer after it.
    await p.pass();
    expect([strategy, p.asked(), p.looked.length, await p.pass()]).toEqual([
      strategy,
      1,
      1,
      undefined,
    ]);
    await p.press();
    await p.press();
    expect([strategy, p.asked(), await p.pass()]).toEqual([strategy, 3, undefined]);
  }
});

test('by itself it asks once, a random moment after the failure, and mounts', async () => {
  const p = await page('idle', ['gone', 'ok']);
  p.answering(200);
  await p.idle();
  const waited = (await p.pass()) ?? expect.unreachable('no timer was set');
  expect(waited).toBeGreaterThanOrEqual(1);
  expect(waited).toBeLessThan(3);
  expect(p.looked).toEqual(['/islands/like.js']);
  expect([p.asked(), p.mounts()]).toEqual([2, 1]);
  expect(p.root.getAttribute('data-x-failed')).toBeNull();
  expect(await p.pass()).toBeUndefined();
});

test('it waits as long as the refusal says, and asks no second time by itself', async () => {
  const p = await page('idle', ['gone', 'gone', 'ok']);
  p.answering(429, { 'retry-after': '20' });
  await p.idle();
  await p.pass();
  expect(p.asked()).toBe(1);
  const waited = (await p.pass()) ?? expect.unreachable('no timer was set');
  expect(waited).toBeGreaterThanOrEqual(20);
  expect(waited).toBeLessThan(22);
  expect([p.asked(), await p.pass()]).toEqual([2, undefined]);
  // After that it is the visitor's again.
  await p.press();
  expect([p.asked(), p.mounts(), p.pressed()]).toEqual([3, 1, 1]);
});

test('with no connection it waits for one, and a press meanwhile wins', async () => {
  const p = await page('idle', ['gone', 'ok']);
  await p.idle();
  await p.pass();
  expect([p.asked(), await p.pass()]).toEqual([1, undefined]);
  await p.connected();
  expect([p.asked(), p.mounts()]).toEqual([2, 1]);

  const pressed = await page('idle', ['gone', 'ok']);
  await pressed.idle();
  await pressed.press();
  await pressed.pass();
  await pressed.connected();
  expect([pressed.asked(), pressed.mounts(), pressed.looked]).toEqual([2, 1, []]);
});

test('visible: scrolled back into view, or pressed, it asks again; mounted, it is let go of', async () => {
  const scrolled = await page('visible', ['gone', 'ok']);
  await scrolled.scroll();
  await scrolled.scroll();
  expect([scrolled.asked(), scrolled.mounts(), scrolled.watched()]).toEqual([2, 1, false]);
  const pressed = await page('visible', ['gone', 'ok']);
  await pressed.scroll();
  await pressed.press();
  expect([pressed.asked(), pressed.mounts(), pressed.watched()]).toEqual([2, 1, false]);
});

// The chunk is here and its own code refused: asked again it would do half of its work twice.
test.each<Strategy>(['interaction', 'idle', 'visible'])(
  '%s: a mount() that threw is not tried again',
  async (strategy) => {
    const p = await page(strategy, ['throws', 'ok']);
    if (strategy === 'visible') await p.scroll();
    else await p.press();
    await p.press();
    await p.scroll();
    expect([p.asked(), p.mounts(), p.root.listening()]).toEqual([1, 0, []]);
    expect(await p.pass()).toBeUndefined();
    expect(p.root.getAttribute('data-x-failed')).toBe('mount threw');
  },
);

/** What the client router does to the islands of a page it swaps out. */
const letGo = (root: FakeElement): void => {
  const dom = Object.assign(root, { hasAttribute: () => true, querySelectorAll: () => [] });
  disposeIslands(dom as unknown as Element);
};

test('an island the page let go of is not asked for by what is left of it', async () => {
  const p = await page('idle', ['ok']);
  letGo(p.root);
  await p.idle();
  expect(p.asked()).toBe(0);
});

// Its browser goes idle on the NEXT page: mounted there, in markup that left the document, it ran
// its timers for the life of the tab, and nothing would ever dispose it.
test('nor is one whose chunk had failed, before the page let go of it or after', async () => {
  const failed = await page('idle', ['gone', 'ok']);
  await failed.press();
  letGo(failed.root);
  await settle();
  await failed.pass();
  await failed.connected();
  await failed.idle();
  expect([failed.asked(), failed.mounts()]).toEqual([1, 0]);
  const failing = await page('idle', ['gone', 'ok']);
  const press = failing.press();
  letGo(failing.root);
  await press;
  await failing.idle();
  expect([failing.asked(), failing.mounts()]).toEqual([1, 0]);
});
