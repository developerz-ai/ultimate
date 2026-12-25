// An island whose chunk request failed once: the next press asks for it again, and mounts. The
// runtime's own text, its `import()` answered here so that a test decides which request fails.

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
  new Function(source.replace('import(', '__xImport('))();
  return {
    root,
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

test('a chunk that is gone is asked for by a press, never by itself', async () => {
  for (const strategy of ['interaction', 'idle', 'visible'] as const) {
    const p = await page(strategy, []);
    if (strategy === 'visible') await p.scroll();
    else await p.press();
    for (let turn = 0; turn < 5; turn += 1) await settle();
    expect([strategy, p.asked()]).toEqual([strategy, 1]);
    await p.press();
    await p.press();
    expect([strategy, p.asked()]).toEqual([strategy, 3]);
  }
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
  await failed.idle();
  expect([failed.asked(), failed.mounts()]).toEqual([1, 0]);
  const failing = await page('idle', ['gone', 'ok']);
  const press = failing.press();
  letGo(failing.root);
  await press;
  await failing.idle();
  expect([failing.asked(), failing.mounts()]).toEqual([1, 0]);
});
