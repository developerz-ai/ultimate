// The ancestor-clipping cases of the actionability wait (#1525): a scroll pane that shows a strip of a
// tall target, one axis clipping, a scaled pane, nested panes, a body whose overflow belongs to the
// window, and the window-only second pass for when the clip estimate is wrong. On the scripted page
// of `cdp-pointer-probe-fixture.ts`; what the browser lays out is the e2e suite's.

import { describe, expect, test } from 'bun:test';
import {
  type Box,
  type FakeNode,
  node,
  pane,
  run,
  targetWith,
  WINDOW,
} from './cdp-pointer-probe-fixture';

describe('pointerProbe ancestor clipping', () => {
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

  test("a body whose overflow belongs to the window is skipped, and a nested pane's clip is kept", async () => {
    const root = node('html', 'root');
    Object.assign(root, { style: { overflowX: 'visible', overflowY: 'visible' } });
    const body = pane(
      'body',
      { left: 0, top: 0, width: 800, height: 100 },
      { x: 'hidden', y: 'hidden' },
    );
    // A pane inside the body that really clips: y 200..240. The body's own 100px must not erase it.
    const inner = pane(
      'inner',
      { left: 0, top: 200, width: 100, height: 40 },
      { x: 'auto', y: 'auto' },
    );
    inner.parentElement = body;
    const page = node('div', 'page');
    const tall: Box = { left: 0, top: 0, width: 100, height: 600 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => tall);
        el.parentElement = inner;
        // Only the pane's strip (y 200..240) is the target: everywhere else the page is hit.
        return {
          target: () => el,
          body,
          root,
          hit: (_f, t, _x, y) => (y >= 200 && y < 240 ? t : page),
        };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [50, 220] });
  });

  test('a body that really clips (the root clips too) keeps its box', async () => {
    const root = node('html', 'root');
    Object.assign(root, { style: { overflowX: 'auto', overflowY: 'auto' } });
    const body = pane(
      'body',
      { left: 0, top: 0, width: 800, height: 100 },
      { x: 'hidden', y: 'hidden' },
    );
    const tall: Box = { left: 0, top: 0, width: 100, height: 600 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => tall);
        el.parentElement = body;
        return { target: () => el, body, root };
      },
      200,
      '#go',
      WINDOW,
    );
    // Clipped to the body's 100px: the middle of that strip, not of the 600px box.
    expect(answer).toEqual({ at: [50, 50] });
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

  test('a contained body (contain: paint) does not hand its overflow to the window, so it keeps clipping', async () => {
    const root = node('html', 'root');
    Object.assign(root, { style: { overflowX: 'visible', overflowY: 'visible' } });
    const body = pane(
      'body',
      { left: 0, top: 0, width: 800, height: 100 },
      { x: 'clip', y: 'clip' },
      { style: { overflowX: 'clip', overflowY: 'clip', contain: 'paint' } },
    );
    const page = node('div', 'page');
    const tall: Box = { left: 0, top: 0, width: 100, height: 600 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => tall);
        el.parentElement = body;
        // Painted only inside the body's 100px: the window's samples (150, 300, 450) are all the page.
        return { target: () => el, body, root, hit: (_f, t, _x, y) => (y < 100 ? t : page) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [50, 50] });
  });

  test("a contained root (html { contain: paint }) does not hand the body's overflow to the window either", async () => {
    const root = node('html', 'root');
    Object.assign(root, {
      style: { overflowX: 'visible', overflowY: 'visible', contain: 'paint' },
    });
    const body = pane(
      'body',
      { left: 0, top: 0, width: 800, height: 100 },
      { x: 'clip', y: 'clip' },
    );
    const page = node('div', 'page');
    const tall: Box = { left: 0, top: 0, width: 100, height: 600 };
    const { answer } = await run(
      (frameOf) => {
        const el = targetWith(frameOf, () => tall);
        el.parentElement = body;
        return { target: () => el, body, root, hit: (_f, t, _x, y) => (y < 100 ? t : page) };
      },
      200,
      '#go',
      WINDOW,
    );
    expect(answer).toEqual({ at: [50, 50] });
  });

  test.each([['size'], ['inline-size'], ['style'], ['layout style'], ['strict']])(
    'html { contain: %s } keeps the body clipping, as any containment does',
    async (contain) => {
      const root = node('html', 'root');
      Object.assign(root, { style: { overflowX: 'visible', overflowY: 'visible', contain } });
      const body = pane(
        'body',
        { left: 0, top: 0, width: 800, height: 100 },
        { x: 'clip', y: 'clip' },
      );
      const page = node('div', 'page');
      const tall: Box = { left: 0, top: 0, width: 100, height: 600 };
      const { answer } = await run(
        (frameOf) => {
          const el = targetWith(frameOf, () => tall);
          el.parentElement = body;
          return { target: () => el, body, root, hit: (_f, t, _x, y) => (y < 100 ? t : page) };
        },
        200,
        '#go',
        WINDOW,
      );
      expect(answer).toEqual({ at: [50, 50] });
    },
  );
});
