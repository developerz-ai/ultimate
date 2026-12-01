// The layout edge cases of the actionability wait (#1525), each on the scripted page: repeated
// layout shifts, a scroll pane that clips the target, a target only part of which can be hit, a
// target that never holds still, and the two things the probe does not search (iframes and shadow
// roots), which it must name rather than time out on. What the browser lays out is the e2e
// suite's; what is proved here is the probe's rule for it.

import { describe, expect, test } from 'bun:test';
import { pointerProbe } from './cdp-pointer-probe';
import { type Box, type FakeNode, node, run, targetWith } from './cdp-pointer-probe-fixture';

const WINDOW = { width: 800, height: 600 };

/** An ancestor that clips: its overflow per axis, its client box and its own rect. */
const pane = (
  id: string,
  rect: Box,
  overflow: { x: string; y: string },
  extra: Record<string, unknown> = {},
): FakeNode => {
  const one = node('div', id);
  Object.assign(one, {
    style: { overflowX: overflow.x, overflowY: overflow.y },
    clientLeft: 0,
    clientTop: 0,
    clientWidth: rect.width,
    clientHeight: rect.height,
    getBoundingClientRect: (): Box => rect,
    ...extra,
  });
  return one;
};

describe('pointerProbe edge cases', () => {
  test('two equal layout shifts to the same offscreen place are each scrolled back from', async () => {
    const shown: Box = { left: 10, top: 20, width: 100, height: 40 };
    const pushed: Box = { left: 10, top: 1500, width: 100, height: 40 };
    const back: Box = { left: 10, top: 300, width: 100, height: 40 };
    const veil = node('div', 'veil');
    let el: ReturnType<typeof targetWith> | undefined;
    const { answer } = await run(
      (frameOf) => {
        // On screen once, shifted away (scroll 2 brings it back, but an overlay covers it), then
        // shifted to the very same place again; scroll 3 brings it back with the overlay gone.
        el = targetWith(frameOf, (frame) => {
          const scrolls = el?.scrolls ?? 0;
          if (frame < 1) return shown;
          if (scrolls < 2) return pushed;
          if (scrolls === 2) return frame < 4 ? back : pushed;
          return back;
        });
        return { target: () => el ?? null, hit: (_f, t) => ((el?.scrolls ?? 0) < 3 ? veil : t) };
      },
      400,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [60, 320] });
    expect(el?.scrolls).toBe(3);
  });

  test('a tall target in a small scroll pane is pressed on the strip the pane shows', async () => {
    const pane = node('div', 'pane');
    Object.assign(pane, {
      style: { overflowX: 'visible', overflowY: 'auto' },
      clientLeft: 0,
      clientTop: 0,
      clientWidth: 100,
      clientHeight: 100,
      getBoundingClientRect: (): Box => ({ left: 0, top: 0, width: 100, height: 100 }),
    });
    const page = node('div', 'page');
    const tall: Box = { left: 0, top: -450, width: 100, height: 1000 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => tall);
        el.parentElement = pane;
        // Only the pane's strip shows the target: below it the page is hit, though the target's
        // box (clipped to the window alone) reaches y=550.
        return { target: () => el, hit: (_f, t, _x, y) => (y < 100 ? t : page) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [50, 50] });
  });

  test('a target only part of whose box can be hit is pressed where it can', async () => {
    const around: Box = { left: 0, top: 0, width: 200, height: 200 };
    const page = node('div', 'page');
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        // A clip-path (or a transform's empty corner) removes the middle: only x < 90 is the target.
        return { target: () => el, hit: (_f, t, x) => (x < 90 ? t : page) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [50, 50] });
  });

  test('a target that never holds still says it kept moving, and names the wait', async () => {
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, (frame) => ({
          left: 10 + frame * 3,
          top: 20,
          width: 100,
          height: 40,
        }));
        return { target: () => el };
      },
      100,
      '#go',
      WINDOW,
    );
    expect('blocked' in answer && answer.blocked).toContain('kept moving');
    expect('blocked' in answer && answer.blocked).toContain('animation');
  });

  test('an iframe over the target is named, with the limit that its content is not searched', async () => {
    const frame: FakeNode = node('iframe', 'ad');
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => ({ left: 10, top: 20, width: 100, height: 40 }));
        return { target: () => el, hit: () => frame };
      },
      100,
      '#go',
      WINDOW,
    );
    const why = 'blocked' in answer ? answer.blocked : '';
    expect(why).toContain('<iframe#ad>');
    expect(why).toContain('not searched');
  });

  test('a selector that matches nothing says what a page with iframes or shadow roots hides', async () => {
    const host = Object.assign(node('x-card'), { shadowRoot: {} });
    const probe = new Function('document', `return ${pointerProbe('#inside', 50)}`);
    const answer = await probe({
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector === 'iframe, frame' ? [node('iframe')] : [host, node('p')],
    });
    expect(answer).toEqual({ missing: true, unsearched: ['an iframe', 'an open shadow root'] });
  });

  test('a page with neither has nothing to add to a missing selector', async () => {
    const probe = new Function('document', `return ${pointerProbe('#none', 50)}`);
    expect(await probe({ querySelector: () => null, querySelectorAll: () => [] })).toEqual({
      missing: true,
    });
  });

  test('a pointer already on the target keeps its point, so a hover that covers the middle is not chased', async () => {
    const around: Box = { left: 0, top: 0, width: 200, height: 200 };
    const menu = node('ul', 'menu');
    // Both the middle and the quarter the pointer reached hit the target now: the pointer's own
    // position is answered, not the middle the first sample would have preferred.
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        return { target: () => el, hit: () => el };
      },
      200,
      '#go',
      WINDOW,
      [50, 50],
    );
    expect(answer).toEqual({ at: [50, 50] });
    // It no longer hits: the probe picks a point that does, and names nothing else.
    const moved = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        return { target: () => el, hit: (_f, t, x) => (x < 90 ? menu : t) };
      },
      200,
      '#go',
      WINDOW,
      [50, 50],
    );
    expect(moved.answer).toEqual({ at: [100, 100] });
  });

  test('the ancestors are read once per poll, not once per fragment', async () => {
    const fragments: Box[] = Array.from({ length: 200 }, (_, row) => ({
      left: 0,
      top: row * 10,
      width: 50,
      height: 10,
    }));
    const around: Box = { left: 0, top: 0, width: 50, height: 2000 };
    const veil = node('div', 'veil');
    let chain: FakeNode | null = null;
    for (let depth = 0; depth < 30; depth += 1) {
      const up = pane(
        `p${depth}`,
        { left: 0, top: 0, width: 800, height: 600 },
        { x: 'hidden', y: 'hidden' },
      );
      up.parentElement = chain;
      chain = up;
    }
    const { frames, styleReads } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        Object.assign(el, { getClientRects: () => fragments });
        el.parentElement = chain;
        return { target: () => el, hit: () => veil };
      },
      100,
      '#go',
      WINDOW,
    );
    // 30 ancestors a poll, however many fragments: 200 fragments x 30 would be 6,000 a poll.
    expect(styleReads).toBeLessThanOrEqual(30 * (frames + 1));
  });

  test('only an axis the ancestor clips is clipped: overflow-x: clip leaves the target free below the pane', async () => {
    const outer = pane(
      'pane',
      { left: 0, top: 0, width: 100, height: 100 },
      { x: 'clip', y: 'visible' },
    );
    const veil = node('div', 'veil');
    const long: Box = { left: 0, top: 50, width: 100, height: 200 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => long);
        el.parentElement = outer;
        // An overlay covers y 50..100; the target is clickable from 100 down, where only the
        // clipping X axis would matter.
        return { target: () => el, hit: (_f, t, _x, y) => (y < 100 ? veil : t) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [50, 150] });
  });

  test("an ancestor's clip is read in viewport coordinates when a transform scales it", async () => {
    // A 100px pane drawn at twice the size: its rect is 200 wide, its client box 100.
    const scaled = pane(
      'pane',
      { left: 0, top: 0, width: 200, height: 200 },
      { x: 'hidden', y: 'hidden' },
      { offsetWidth: 100, offsetHeight: 100, clientWidth: 100, clientHeight: 100 },
    );
    const page = node('div', 'page');
    const tall: Box = { left: 0, top: -400, width: 200, height: 1000 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => tall);
        el.parentElement = scaled;
        // Only the lower half of what the pane shows is hit-testable.
        return { target: () => el, hit: (_f, t, _x, y) => (y >= 100 ? t : page) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [100, 100] });
  });

  test('nested panes are all applied: the inner one alone would leave only points that miss', async () => {
    const outer = pane(
      'outer',
      { left: 0, top: 0, width: 100, height: 100 },
      { x: 'hidden', y: 'hidden' },
    );
    const inner = pane(
      'inner',
      { left: 0, top: 0, width: 100, height: 400 },
      { x: 'auto', y: 'auto' },
    );
    inner.parentElement = outer;
    const page = node('div', 'page');
    const tall: Box = { left: 0, top: 0, width: 100, height: 400 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => tall);
        el.parentElement = inner;
        return { target: () => el, hit: (_f, t, _x, y) => (y < 100 ? t : page) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [50, 50] });
  });

  test.each([
    ['top left', (x: number, y: number) => x < 100 && y < 100, [50, 50]],
    ['top right', (x: number, y: number) => x > 100 && y < 100, [150, 50]],
    ['bottom left', (x: number, y: number) => x < 100 && y > 100, [50, 150]],
    ['bottom right', (x: number, y: number) => x > 100 && y > 100, [150, 150]],
  ] as const)(
    'a target hittable only in its %s quarter is pressed there',
    async (_label, hittable, at) => {
      const around: Box = { left: 0, top: 0, width: 200, height: 200 };
      const page = node('div', 'page');
      const { answer } = await run(
        (frameOf) => {
          const el = targetWith(frameOf, () => around);
          return { target: () => el, hit: (_f, t, x, y) => (hittable(x, y) ? t : page) };
        },
        200,
        '#go',
        WINDOW,
      );
      expect(answer).toEqual({ at });
    },
  );

  test('a target hidden at first and then animating is reported as moving, not as having no box', async () => {
    const none: Box = { left: 0, top: 0, width: 0, height: 0 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, (frame) =>
          frame < 3 ? none : { left: frame * 5, top: 20, width: 100, height: 40 },
        );
        return { target: () => el };
      },
      200,
      '#go',
      WINDOW,
    );
    expect('blocked' in answer && answer.blocked).toContain('kept moving');
  });

  test('a body whose overflow belongs to the window is not a clip: the page below an overlay is pressed', async () => {
    // overflow: hidden on <body> propagates to the viewport, but the estimate reads the body's own
    // 100px box; every point of that estimate is under the overlay, the window's samples are not.
    const body = pane(
      'body',
      { left: 0, top: 0, width: 800, height: 100 },
      { x: 'hidden', y: 'hidden' },
    );
    const veil = node('div', 'veil');
    const tall: Box = { left: 0, top: 0, width: 100, height: 300 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => tall);
        el.parentElement = body;
        return { target: () => el, hit: (_f, t, _x, y) => (y < 100 ? veil : t) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [50, 150] });
  });

  test('a clip that does not match what the browser shows (a transformed border box) falls back to the window', async () => {
    // The estimate keeps x 80..120; the overlay is over that strip and the target is clickable at 50.
    const mirrored = pane(
      'pane',
      { left: 80, top: 0, width: 40, height: 100 },
      { x: 'hidden', y: 'hidden' },
    );
    const veil = node('div', 'veil');
    const around: Box = { left: 0, top: 0, width: 200, height: 40 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        el.parentElement = mirrored;
        return { target: () => el, hit: (_f, t, x) => (x >= 80 ? veil : t) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [50, 10] });
  });

  test('overflow-clip-margin lets the target show past the pane: the centre outside the estimate is pressed', async () => {
    const clipped = pane(
      'pane',
      { left: 0, top: 0, width: 100, height: 100 },
      { x: 'clip', y: 'clip' },
    );
    const veil = node('div', 'veil');
    const wide: Box = { left: 0, top: 0, width: 200, height: 40 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => wide);
        el.parentElement = clipped;
        // Under the overlay everywhere the 100px estimate reaches; the margin shows x >= 90 only.
        return { target: () => el, hit: (_f, t, x) => (x < 90 ? veil : t) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [100, 20] });
  });

  test('a point inside an iframe that is a descendant of the target is not a hit: the click would go into the frame', async () => {
    const around: Box = { left: 0, top: 0, width: 200, height: 200 };
    const veil = node('div', 'veil');
    const frame = node('iframe', 'embed');
    // The wrapper's middle is covered, its top-left quarter is the iframe, its top-right is the wrapper.
    const hit = (target: FakeNode, x: number, y: number): FakeNode =>
      x < 100 && y < 100 ? frame : x > 100 && y < 100 ? target : veil;
    const answer = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        el.contains = (other) => other === el || other === frame;
        return { target: () => el, hit: (_f, t, x, y) => hit(t, x, y) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer.answer).toEqual({ at: [150, 50] });
    // The pointer already on the iframe's point does not keep it either.
    const kept = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        el.contains = (other) => other === el || other === frame;
        return { target: () => el, hit: (_f, t, x, y) => hit(t, x, y) };
      },
      200,
      '#go',
      WINDOW,
      [50, 50],
    );
    expect(kept.answer).toEqual({ at: [150, 50] });
  });

  test('when only an iframe is under every point, it is named with the limit', async () => {
    const around: Box = { left: 0, top: 0, width: 200, height: 200 };
    const frame = node('iframe', 'embed');
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => around);
        el.contains = (other) => other === el || other === frame;
        return { target: () => el, hit: () => frame };
      },
      100,
      '#go',
      WINDOW,
    );
    expect('blocked' in answer && answer.blocked).toContain('<iframe#embed>');
    expect('blocked' in answer && answer.blocked).toContain('not searched');
  });

  test('a target the ancestor clip leaves nothing of is pressed on the strip the window shows', async () => {
    // A static overflow-hidden ancestor whose box misses the target entirely (the target is fixed,
    // so it is not really clipped by it), and a target that starts above the window.
    const clipper = pane(
      'clipper',
      { left: 0, top: 300, width: 100, height: 100 },
      { x: 'hidden', y: 'hidden' },
    );
    const fixed: Box = { left: 0, top: -500, width: 100, height: 600 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => fixed);
        el.parentElement = clipper;
        return { target: () => el, hit: (_f, t, _x, y) => (y >= 0 ? t : null) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [50, 50] });
  });
});
