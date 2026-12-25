// An island whose chunk request failed once: the next press asks for it again, and mounts, and the
// runtime asks by itself. The runtime's own text, its `import()`, its `fetch` and its timers
// answered here, so that a test decides which request fails and when a moment has passed.

import { afterEach, expect, spyOn, test } from 'bun:test';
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

type Answer = 'ok' | 'gone' | 'throws';

/**
 * `answers`, one a request: the chunk arrives, never arrives, or arrives and its `mount` throws.
 * `islands` roots of the one script are on the page.
 */
async function page(strategy: Strategy, answers: readonly Answer[], islands = 1) {
  const root = new FakeElement('div');
  const more = Array.from({ length: islands - 1 }, () => new FakeElement('div'));
  for (const one of more) one.setAttribute('data-x-entry', '/islands/like.js');
  const button = new FakeElement('button');
  root.appendChild(button);
  root.setAttribute('data-x-entry', '/islands/like.js');
  let asked = 0;
  let mounts = 0;
  let inView: ((entries: readonly { isIntersecting: boolean }[]) => void) | undefined;
  const idle: (() => void)[] = [];
  let later: Answer = 'gone';
  globals['__xImport'] = () => {
    const answer = answers[asked] ?? later;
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
    querySelectorAll: (selector: string) =>
      selector.includes(`"${strategy}"`) ? [root, ...more] : [],
    querySelector: () => null,
  };
  globals['requestIdleCallback'] = (go: () => void) => {
    idle.push(go);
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
  const looked: string[] = [];
  let look = (): Promise<Response> => Promise.reject(new TypeError('Failed to fetch'));
  const world = {
    setTimeout: (run: () => void, ms: number) => timers.push({ run, ms }),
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
    more,
    looked,
    /** Timers set and not run yet. */
    waiting: () => timers.filter(({ ms }) => ms >= 0).length,
    /** What a request past the last of `answers` gets from here on. */
    imports: (answer: Answer) => {
      later = answer;
    },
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
    press: async () => {
      root.fire('click', { target: button });
      await settle();
    },
    idle: async () => {
      for (const go of idle) go();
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

test('a chunk that is gone is asked for once by itself, then only by a press', async () => {
  for (const strategy of ['interaction', 'idle', 'visible'] as const) {
    const p = await page(strategy, []);
    p.answering(404);
    if (strategy === 'visible') await p.scroll();
    else await p.press();
    await p.pass();
    await p.pass();
    expect([strategy, p.looked.length, p.asked(), await p.pass()]).toEqual([
      strategy,
      1,
      2,
      undefined,
    ]);
    await p.press();
    await p.press();
    expect([strategy, p.asked(), await p.pass()]).toEqual([strategy, 4, undefined]);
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
  // The script is there: no more waiting.
  expect(await p.pass()).toBe(0);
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
  expect(await p.pass()).toBe(20);
  expect([p.asked(), await p.pass()]).toEqual([2, undefined]);
  // After that it is the visitor's again.
  await p.press();
  expect([p.asked(), p.mounts(), p.pressed()]).toEqual([3, 1, 1]);
});

/** A server that is away: nobody answers at all, or what stands before it says so. */
const AWAY: readonly (readonly [string, number | undefined])[] = [
  ['nobody answers', undefined],
  ['a proxy answers 502', 502],
  ['a server on its way down answers 503', 503],
];

test.each(AWAY)('%s: it looks again until the server is back, then mounts', async (_, status) => {
  const p = await page('idle', ['gone', 'ok']);
  if (status !== undefined) p.answering(status);
  await p.idle();
  // Longer away than any fixed second look would wait for.
  const pauses: number[] = [];
  for (let look = 0; look < 7; look += 1) pauses.push((await p.pass()) ?? Number.NaN);
  expect([p.looked.length, p.asked()]).toEqual([7, 1]);
  // Twice as long each time, up to a ceiling, and never at a moment every page would share.
  for (const [look, pause] of pauses.entries()) {
    const least = Math.min(2 ** look, 16);
    expect(pause).toBeGreaterThanOrEqual(least);
    expect(pause).toBeLessThan(3 * least);
  }
  p.answering(200);
  await p.pass();
  await p.pass();
  expect([p.asked(), p.mounts(), await p.pass()]).toEqual([2, 1, undefined]);
  expect(p.root.getAttribute('data-x-failed')).toBeNull();
});

test('a server that is away and says for how long is not asked before that', async () => {
  const p = await page('idle', ['gone', 'ok']);
  p.answering(503, { 'retry-after': '20' });
  await p.idle();
  await p.pass();
  expect(await p.pass()).toBeGreaterThanOrEqual(22);
  // A date is no number of seconds: the pause is the runtime's own, never none.
  p.answering(503, { 'retry-after': 'Fri, 25 Dec 2026 15:12:58 GMT' });
  await p.pass();
  expect(await p.pass()).toBeGreaterThanOrEqual(8);
});

test('the file is there and the import fails again: three more looks, then a press asks', async () => {
  const p = await page('idle', []);
  p.answering(200);
  await p.idle();
  for (let turn = 0; (await p.pass()) !== undefined; turn += 1) expect(turn).toBeLessThan(20);
  expect([p.looked.length, p.asked()]).toEqual([4, 5]);
  await p.press();
  expect([p.asked(), await p.pass()]).toEqual([6, undefined]);
});

test('the connection breaks again between the look and the import: it still comes back', async () => {
  const p = await page('idle', ['gone', 'gone', 'ok']);
  p.answering(200);
  await p.idle();
  for (let turn = 0; (await p.pass()) !== undefined; turn += 1) expect(turn).toBeLessThan(20);
  expect([p.asked(), p.mounts()]).toEqual([3, 1]);
});

test('forty islands of one script are one question a pause, and all of them come back', async () => {
  const p = await page('idle', ['gone'], 40);
  await p.idle();
  expect(p.waiting()).toBe(1);
  for (let look = 0; look < 5; look += 1) await p.pass();
  expect([p.looked.length, p.waiting()]).toEqual([5, 1]);
  p.answering(200);
  p.imports('ok');
  await p.pass();
  await p.pass();
  expect([p.mounts(), p.waiting()]).toEqual([40, 0]);
});

test('two scripts are asked for each at its own moment', async () => {
  const p = await page('idle', ['gone'], 2);
  p.more[0]?.setAttribute('data-x-entry', '/islands/feed.js');
  await p.idle();
  const pauses = [await p.pass(), await p.pass()];
  expect(p.looked.toSorted()).toEqual(['/islands/feed.js', '/islands/like.js']);
  expect(pauses[0]).not.toBe(pauses[1]);
});

test('a night with the server gone: one timer, the longest pause, and nothing written', async () => {
  const p = await page('idle', ['gone'], 8);
  await p.idle();
  for (let look = 0; look < 5; look += 1) await p.pass();
  const marks: string[] = [];
  const [root] = [p.root];
  const set = root.setAttribute.bind(root);
  root.setAttribute = (name: string, value: string) => {
    marks.push(name);
    set(name, value);
  };
  const said = spyOn(console, 'error');
  const pauses = new Set<number>();
  for (let look = 0; look < 1_000; look += 1) {
    pauses.add((await p.pass()) ?? Number.NaN);
    if (p.waiting() !== 1) expect.unreachable(`${String(p.waiting())} timers at look ${look}`);
  }
  expect(Math.min(...pauses)).toBeGreaterThanOrEqual(16);
  expect(Math.max(...pauses)).toBeLessThan(48);
  // No import and no mark while nobody answers: a reporter that watches the mark has one to report.
  expect([p.asked(), marks, said.mock.calls]).toEqual([8, [], []]);
  said.mockRestore();
  p.answering(200);
  p.imports('ok');
  await p.pass();
  await p.pass();
  expect([p.mounts(), p.waiting()]).toEqual([8, 0]);
});

test('a script that is gone for good leaves its status in the mark, one that is waited for does not', async () => {
  const p = await page('idle', []);
  await p.idle();
  await p.pass();
  expect(p.root.getAttribute('data-x-failed')).toBe('Failed to fetch');
  p.answering(404);
  await p.pass();
  await p.pass();
  // Text, as the DOM keeps it: the stand-in holds the number it was given.
  expect([String(p.root.getAttribute('data-x-failed')), p.waiting()]).toEqual(['404', 0]);
});

test('a script that is gone keeps its status through a press, and through the next view', async () => {
  const pressed = await page('interaction', []);
  pressed.answering(404);
  await pressed.press();
  await pressed.pass();
  await pressed.pass();
  expect(String(pressed.root.getAttribute('data-x-failed'))).toBe('404');
  await pressed.press();
  expect([pressed.asked(), String(pressed.root.getAttribute('data-x-failed'))]).toEqual([3, '404']);

  const seen = await page('visible', []);
  seen.answering(404);
  await seen.scroll();
  await seen.pass();
  await seen.pass();
  await seen.scroll();
  expect([seen.asked(), String(seen.root.getAttribute('data-x-failed'))]).toEqual([3, '404']);
});

test('a script that came after a 404 and whose mount threw keeps the reason it threw', async () => {
  const p = await page('idle', ['gone', 'throws']);
  p.answering(404);
  await p.idle();
  await p.pass();
  await p.pass();
  expect(p.root.getAttribute('data-x-failed')).toBe('mount threw');
});

// was: "with no connection the look finds nothing, and a press asks; one that came first wins"
test('a press that came first wins: the waiting look asks nothing', async () => {
  const pressed = await page('idle', ['gone', 'ok']);
  await pressed.idle();
  await pressed.pass();
  await pressed.press();
  expect([pressed.asked(), pressed.mounts(), pressed.pressed()]).toEqual([2, 1, 1]);
  await pressed.pass();
  expect([pressed.looked.length, await pressed.pass(), pressed.asked()]).toEqual([1, undefined, 2]);
});

test('a look that found nobody waiting is over: the next island of that script gets its own', async () => {
  const p = await page('interaction', ['gone', 'ok', 'gone', 'ok'], 2);
  const next = p.more[0] ?? expect.unreachable('the page has two islands');
  await p.press();
  await p.press();
  await p.pass();
  expect([p.asked(), p.mounts(), p.waiting()]).toEqual([2, 1, 0]);
  next.fire('click', { target: next });
  await settle();
  expect([p.asked(), p.waiting()]).toEqual([3, 1]);
  p.answering(200);
  await p.pass();
  await p.pass();
  expect([p.asked(), p.mounts()]).toEqual([4, 2]);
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
  failed.answering(200);
  await failed.pass();
  await failed.pass();
  await failed.idle();
  expect([failed.asked(), failed.mounts()]).toEqual([1, 0]);
  const failing = await page('idle', ['gone', 'ok']);
  const press = failing.press();
  letGo(failing.root);
  await press;
  await failing.idle();
  expect([failing.asked(), failing.mounts()]).toEqual([1, 0]);
});
