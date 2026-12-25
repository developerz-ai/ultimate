// #474, reproduced: the harness set `ready` after fonts and a few quiet frames and never cleared it,
// while an island on the `idle` strategy mounts up to IDLE_HYDRATE_TIMEOUT_MS later — idle time
// the activity counter does not see. `settleReadiness` stopped on `ready`, so on a busy machine the
// capture read `mounted: false` and reported "did not finish mounting" with the window unused.

import { describe, expect, test } from 'bun:test';
import { HARNESS_GLOBAL, harnessScript, untilExpression } from './island-harness-script';
import type { IslandReadiness } from './island-verdict';
import { settleReadiness } from './shot-settle';

const BOX = { x: 0, y: 0, width: 320, height: 48 };
const readiness = (mounted: boolean, box = BOX, filled = true): IslandReadiness =>
  ({
    harness: true,
    ready: true,
    mounted,
    failed: null,
    box,
    filled,
  }) as unknown as IslandReadiness;

describe('unit · the settle waits for the mount, not only for quiet (#474)', () => {
  test('ready-but-unmounted keeps polling inside the window, and the mount is seen', async () => {
    const answers = [false, false, false, true].map((mounted) => readiness(mounted));
    let calls = 0;
    const settled = await settleReadiness(async () => answers[Math.min(calls++, 3)] ?? null, {
      windowMs: 1000,
      pollMs: 10,
      sleep: async () => undefined,
    });
    expect(settled?.mounted).toBe(true);
    expect(calls).toBe(4);
  });

  // A toast region: mounted at once, its notes drawn 200 ms later. Stopping at the mount read 0x0.
  test('mounted with no box, or an empty one, keeps polling until it paints', async () => {
    const empty = { x: 0, y: 0, width: 0, height: 0 };
    const answers = [
      readiness(true, empty, false),
      readiness(true, BOX, false),
      readiness(true, BOX, true),
    ];
    let calls = 0;
    const settled = await settleReadiness(async () => answers[Math.min(calls++, 2)] ?? null, {
      windowMs: 1000,
      pollMs: 10,
      sleep: async () => undefined,
    });
    expect(settled?.box.height).toBe(48);
    expect(settled?.filled).toBe(true);
    expect(calls).toBe(3);
  });

  test('one that never paints waits out the window, then answers what it saw', async () => {
    const empty = { x: 0, y: 0, width: 0, height: 0 };
    let calls = 0;
    const settled = await settleReadiness(
      async () => {
        calls += 1;
        return readiness(true, empty, false);
      },
      { windowMs: 50, pollMs: 10, sleep: async () => undefined },
    );
    expect(settled?.box.width).toBe(0);
    expect(calls).toBe(6);
  });

  test('a failed mount is an answer too, and ends the wait', async () => {
    let calls = 0;
    const failed = { ...readiness(false), failed: 'boom' } as IslandReadiness;
    const settled = await settleReadiness(async () => (calls++ === 0 ? readiness(false) : failed), {
      windowMs: 1000,
      pollMs: 10,
      sleep: async () => undefined,
    });
    expect(settled?.failed).toBe('boom');
    expect(calls).toBe(2);
  });

  test('the page counts quiet frames only once the island has mounted or failed', async () => {
    const page = await framesOf();
    expect(page.readyAfter(20)).toBe(false);
    page.attributes.add('data-x-mounted');
    expect(page.readyAfter(20)).toBe(true);
  });
});

/** The real script on a page of one island, its frames run by hand. */
async function framesOf(waits = false) {
  const frames: (() => void)[] = [];
  const attributes = new Set<string>();
  const fonts = { ready: Promise.resolve(), status: 'loaded' };
  const host = { hasAttribute: (name: string) => attributes.has(name) };
  const window: Record<string, unknown> = {};
  const script = harnessScript({
    stubs: [],
    now: '2026-03-04T09:00:00.000Z',
    timeZone: 'UTC',
    waits,
  });
  new Function('window', 'document', 'navigator', 'requestAnimationFrame', script)(
    window,
    { fonts, querySelector: () => host },
    {},
    (fn: () => void) => frames.push(fn),
  );
  await Promise.resolve();
  await Promise.resolve();
  const page = window[HARNESS_GLOBAL] as { ready: boolean; reach: (yes: boolean) => void };
  const readyAfter = (count: number): boolean => {
    for (let i = 0; i < count; i += 1) frames.shift()?.();
    return page.ready;
  };
  return { attributes, fonts, reach: page.reach, readyAfter };
}

// #1883: a timer is not activity, so a debounced search was photographed at "Loading…"; and a font
// only the component's own text asks for starts loading after the one wait, which is before the mount.
describe('unit · the page waits for the state a timer leads to, and for its fonts (#1883)', () => {
  test('mounted and quiet is not ready until the probe says that `until` holds', async () => {
    const page = await framesOf(true);
    page.attributes.add('data-x-mounted');
    expect(page.readyAfter(20)).toBe(false);
    page.reach(true);
    // Quiet is counted from there: what the state draws may ask for a font.
    expect(page.readyAfter(1)).toBe(false);
    expect(page.readyAfter(20)).toBe(true);
  });

  test('an `until` that stops holding takes ready back at once, and quiet starts again', async () => {
    const page = await framesOf(true);
    page.attributes.add('data-x-mounted');
    page.reach(true);
    expect(page.readyAfter(20)).toBe(true);
    page.reach(false);
    expect(page.readyAfter(0)).toBe(false);
    page.reach(true);
    expect(page.readyAfter(1)).toBe(false);
    expect(page.readyAfter(20)).toBe(true);
  });

  test('the settle ends on a match that holds now, not on one that went away', async () => {
    const seen = (reached: boolean) => ({ ...readiness(true), until: { reached } });
    const answers = [seen(false), seen(false), seen(true)];
    let calls = 0;
    const settled = await settleReadiness(async () => answers[Math.min(calls++, 2)] ?? null, {
      windowMs: 1000,
      pollMs: 10,
      sleep: async () => undefined,
    });
    expect(settled?.until?.reached).toBe(true);
    expect(calls).toBe(3);
  });

  test('a font that starts loading after the mount is waited for', async () => {
    const page = await framesOf();
    page.attributes.add('data-x-mounted');
    page.fonts.status = 'loading';
    expect(page.readyAfter(20)).toBe(false);
    page.fonts.status = 'loaded';
    expect(page.readyAfter(20)).toBe(true);
  });

  test('a failed mount waits for neither, so its own error is what is reported', async () => {
    const page = await framesOf(true);
    page.attributes.add('data-x-failed');
    page.fonts.status = 'loading';
    page.reach(false);
    expect(page.readyAfter(20)).toBe(true);
  });
});

// What the browser runs, evaluated here: the wrapper decides what counts as an answer.
describe('unit · what an `until` answers', () => {
  const ask = (until: string): unknown => new Function(`return ${untilExpression(until)}`)();

  test('true and false as they are, anything else as its text', () => {
    expect(ask('1 + 1 === 2')).toBe(true);
    expect(ask('1 > 2')).toBe(false);
    expect(ask('1')).toBe('1');
    expect(ask('null')).toBe('null');
    expect(ask('Promise.resolve(true)')).toBe('[object Promise]');
  });

  test('a comment at its end cannot swallow the wrapper', () => {
    expect(ask('true // drawn')).toBe(true);
  });
});
